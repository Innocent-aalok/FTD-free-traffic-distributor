import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSupabaseToR2Script,
  NEXT_CONFIG_SNIPPET,
  SINGLE_BUILD_WORKFLOW,
  type ScanResult,
} from "@ftd/shared";

/**
 * `ftd fix`: turns a scan into file changes.
 *
 * Local mode  - safely patches/creates next.config.*, creates the single-build
 *               workflow and (when the Supabase egress trap was found) the
 *               Supabase-to-R2 migration script. `--dry-run` prints only.
 * GitHub mode - creates the branch `ftd/zero-cost-fixes`, commits the same
 *               files and opens a pull request (see lib/github.ts).
 */

export interface FixOperation {
  kind: "create" | "patch" | "note";
  path: string;
  /** new file content for create/patch */
  content?: string;
  detail: string;
}

const DEPLOY_WORKFLOW_RE = /deploy|publish|release|pages|vercel|netlify/i;
const NEXT_CONFIG_RE = /^next\.config\.(ts|mts|js|mjs)$/;

/**
 * Inserts `images: { unoptimized: true }` into an existing next.config when a
 * recognizable object literal is present; returns null when the shape is not
 * safe to patch automatically.
 */
export function patchNextConfig(content: string): string | null {
  if (/unoptimized\s*:\s*true/.test(content)) return null; // already fixed
  if (/images\s*:/.test(content)) return null; // images key present; manual merge needed
  const insertAt = content.search(
    /(?:module\.exports\s*=|export\s+default\s*(?:const\s+\w+\s*:\s*[\w<>,\s]+)?\s*=|const\s+\w+\s*(?::\s*[\w<>,\s]+)?\s*=)\s*\{/,
  );
  if (insertAt === -1) return null;
  const braceAt = content.indexOf("{", insertAt);
  if (braceAt === -1) return null;
  return `${content.slice(0, braceAt + 1)}\n  images: { unoptimized: true },${content.slice(braceAt + 1)}`;
}

export function planFixes(projectDir: string, scan: ScanResult, facts?: { workflows?: string[]; storageRefs?: string[] }): FixOperation[] {
  const operations: FixOperation[] = [];

  // 1. next.config: create or patch
  let configFile: string | null = null;
  let configContent: string | null = null;
  try {
    const entry = readdirSync(projectDir).find((name) => NEXT_CONFIG_RE.test(name)) ?? null;
    if (entry) {
      configFile = entry;
      configContent = readFileSync(join(projectDir, entry), "utf8");
    }
  } catch {
    configFile = null;
  }
  const imageItem = scan.items.find((i) => i.id === "vercel_image_optimization");
  if (configFile === null) {
    if (imageItem && imageItem.severity !== "ok") {
      operations.push({
        kind: "create",
        path: "next.config.ts",
        content: NEXT_CONFIG_SNIPPET,
        detail: "create next.config.ts with images: { unoptimized: true } (no config file exists)",
      });
    }
  } else {
    const patched = configContent === null ? null : patchNextConfig(configContent);
    if (patched !== null) {
      operations.push({
        kind: "patch",
        path: configFile,
        content: patched,
        detail: `insert images: { unoptimized: true } into ${configFile}`,
      });
    } else if (imageItem && imageItem.severity !== "ok") {
      operations.push({
        kind: "note",
        path: configFile,
        detail: `${configFile} already defines an images key - merge manually: ${NEXT_CONFIG_SNIPPET.split("\n").slice(4, 8).join(" ").trim()}`,
      });
    }
  }

  // 2. single-build deploy workflow: create it when there is none (or when
  // several pipelines exist - the extras are then listed for manual removal,
  // FTD never deletes the user's workflows)
  const workflows = facts?.workflows ?? [];
  const deployWorkflows = workflows.filter((name) => DEPLOY_WORKFLOW_RE.test(name));
  const workflowItem = scan.items.find((i) => i.id === "repo_workflows");
  if (deployWorkflows.length !== 1 && workflowItem && workflowItem.severity !== "ok") {
    operations.push({
      kind: "create",
      path: ".github/workflows/ftd-deploy.yml",
      content: SINGLE_BUILD_WORKFLOW,
      detail: "create a single-build deploy workflow (one build per push)",
    });
    if (deployWorkflows.length > 1) {
      operations.push({
        kind: "note",
        path: ".github/workflows/",
        detail: `delete the redundant deploy workflows manually: ${deployWorkflows.join(", ")}`,
      });
    }
  }

  // 3. Supabase -> R2 migration script when the egress trap was found
  if (scan.supabaseToR2Script) {
    operations.push({
      kind: "create",
      path: "scripts/migrate-supabase-to-r2.mjs",
      content: scan.supabaseToR2Script,
      detail: "write the Supabase-to-R2 migration script (run once, then switch the URLs)",
    });
  } else if ((facts?.storageRefs ?? []).length > 0) {
    operations.push({
      kind: "create",
      path: "scripts/migrate-supabase-to-r2.mjs",
      content: buildSupabaseToR2Script(facts?.storageRefs ?? []),
      detail: "write the Supabase-to-R2 migration script (storage references found in src/)",
    });
  }

  return makeCreatesIdempotent(projectDir, operations);
}

/** A create for a file that already exists becomes a note (ftd fix is idempotent). */
function makeCreatesIdempotent(projectDir: string, operations: FixOperation[]): FixOperation[] {
  return operations.map((op) => {
    if (op.kind !== "create") return op;
    try {
      if (existsSync(join(projectDir, op.path))) {
        return { kind: "note", path: op.path, detail: `${op.path} already exists - kept as is` } as FixOperation;
      }
    } catch {
      // unreadable target: keep the create and let the write fail loudly
    }
    return op;
  });
}

export interface ApplyResult {
  applied: Array<{ path: string; kind: FixOperation["kind"] }>;
  notes: string[];
}

/** Applies (or prints) the planned operations. Writes nothing in dry-run mode. */
export function applyFixes(projectDir: string, operations: FixOperation[], dryRun: boolean): ApplyResult {
  const applied: Array<{ path: string; kind: FixOperation["kind"] }> = [];
  const notes: string[] = [];
  for (const op of operations) {
    if (op.kind === "note") {
      notes.push(op.detail);
      continue;
    }
    if (dryRun) {
      console.log(`[dry-run] would ${op.kind} ${op.path}`);
    } else {
      const target = join(projectDir, op.path);
      mkdirSync(target.slice(0, target.lastIndexOf("/")), { recursive: true });
      writeFileSync(target, op.content ?? "");
    }
    applied.push({ path: op.path, kind: op.kind });
  }
  return { applied, notes };
}

export function printPlan(operations: FixOperation[], dryRun: boolean): void {
  if (operations.length === 0) {
    console.log("Nothing to fix - the project already follows the zero-cost setup.");
    return;
  }
  console.log(dryRun ? "Planned changes (dry run):" : "Applying fixes:");
  for (const op of operations) {
    const mark = op.kind === "note" ? "note" : op.kind === "create" ? "create" : "patch";
    console.log(`  [${mark}] ${op.path} - ${op.detail}`);
  }
}
