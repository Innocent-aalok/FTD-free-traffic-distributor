import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Local project inspection for `ftd scan <dir>`: what the scanner engine needs
 * from a plain folder - next.config contents, workflow file names and Supabase
 * Storage public references found in source files.
 */

const CONFIG_RE = /^next\.config\.(ts|mts|js|mjs)$/;
const SUPABASE_PUBLIC_RE = /https?:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\//i;
const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "dist", ".turbo", ".wrangler"]);
const TEXT_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".html", ".css", ".mdx", ".md", ".json"]);
const MAX_FILE_BYTES = 1024 * 1024;

export interface LocalFacts {
  nextConfig: string | null;
  nextConfigPath: string | null;
  workflows: string[];
  storageRefs: string[];
}

function readIfSmall(path: string): string | null {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function walkSources(dir: string, base: string, refs: string[], depth = 0): void {
  if (depth > 6 || refs.length >= 5) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (refs.length >= 5) return;
    const full = join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walkSources(full, base, refs, depth + 1);
      continue;
    }
    if (!TEXT_EXTS.has(entry.slice(entry.lastIndexOf(".")))) continue;
    const content = readIfSmall(full);
    if (!content) continue;
    for (const line of content.split("\n")) {
      if (SUPABASE_PUBLIC_RE.test(line)) {
        refs.push(`${full.slice(base.length + 1)}: ${line.trim().slice(0, 160)}`);
        if (refs.length >= 5) break;
      }
    }
  }
}

/** Collects the scanner facts for a local project folder. */
export function collectLocalFacts(projectDir: string): LocalFacts {
  let entries: string[];
  try {
    entries = readdirSync(projectDir);
  } catch {
    throw new Error(`cannot read directory: ${projectDir}`);
  }

  const configFile = entries.find((name) => CONFIG_RE.test(name)) ?? null;
  const nextConfig = configFile ? readIfSmall(join(projectDir, configFile)) : null;

  let workflows: string[] = [];
  try {
    workflows = readdirSync(join(projectDir, ".github", "workflows"))
      .filter((f) => /\.(yml|yaml)$/.test(f))
      .sort();
  } catch {
    workflows = [];
  }

  const storageRefs: string[] = [];
  for (const srcDir of ["src", "app", "pages", "components", "public"]) {
    walkSources(join(projectDir, srcDir), projectDir, storageRefs);
    if (storageRefs.length >= 5) break;
  }

  return { nextConfig, nextConfigPath: configFile, workflows, storageRefs };
}

export { SUPABASE_PUBLIC_RE };

/** True when the path looks like a URL rather than a local directory. */
export function isHttpTarget(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/** Whether the target exists as a directory (for friendly error messages). */
export function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function fileExists(target: string): boolean {
  return existsSync(target);
}
