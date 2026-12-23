import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
- `ftd init` / `create-ftd-app`: copies templates/nextjs-zero-cost into the
- target directory, renames the project in package.json and prints the setup
- steps. `--yes` skips every prompt with defaults (CI / tests).
 */

const TEMPLATE_PATH_ENV = "FTD_TEMPLATE_PATH";

/** Locates the template: env override > bundled copy > monorepo layout. */
export function findTemplateDir(): string {
  const candidates = [
    process.env[TEMPLATE_PATH_ENV],
    fileURLToPath(new URL("template", import.meta.url)), // bundled copy (published package)
    fileURLToPath(new URL("../../../templates/nextjs-zero-cost", import.meta.url)), // dist/ftd.js layout
    fileURLToPath(new URL("../../../../templates/nextjs-zero-cost", import.meta.url)), // src/commands/*.ts layout
    fileURLToPath(new URL("../../../templates/nextjs-zero-cost", import.meta.url)), // flat fallbacks
    fileURLToPath(new URL("../../templates/nextjs-zero-cost", import.meta.url)),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  throw new Error(
    `template not found - set ${TEMPLATE_PATH_ENV} to the templates/nextjs-zero-cost directory (or run from the FTD repo)`,
  );
}

export interface InitOptions {
  projectName: string;
  targetDir: string;
  /** defaults to the template's own .env.example values */
  envExample?: Record<string, string>;
}

export interface InitResult {
  targetDir: string;
  filesCopied: number;
}

/** Pure copy step (no prompts) - also the unit-tested core of `ftd init`. */
export function scaffoldProject(options: InitOptions): InitResult {
  const templateDir = findTemplateDir();
  const { projectName, targetDir } = options;
  mkdirSync(targetDir, { recursive: true });
  const before = new Set<string>();
  const count = countFiles(templateDir, before);
  cpSync(templateDir, targetDir, {
    recursive: true,
    filter: (src) => {
      const base = src.slice(templateDir.length + 1);
      return !base.startsWith("node_modules") && !base.startsWith(".next") && base !== "package-lock.json" && base !== "pnpm-lock.yaml";
    },
  });

  // rename the project
  const pkgPath = join(targetDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string; version?: string };
  pkg.name = projectName;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  // optional env overrides written into .env.example
  if (options.envExample) {
    const envPath = join(targetDir, ".env.example");
    let envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    for (const [key, value] of Object.entries(options.envExample)) {
      const line = `${key}=${value}`;
      if (new RegExp(`^${key}=`).test(envText)) {
        envText = envText.replace(new RegExp(`^${key}=.*$`, "m"), line);
      } else {
        envText = `${envText.replace(/\s*$/, "")}\n${line}\n`;
      }
    }
    writeFileSync(envPath, envText);
  }

  return { targetDir: resolve(targetDir), filesCopied: count };
}

function countFiles(dir: string, seen: Set<string>): number {
  let count = 0;
  for (const entry of readdirSafe(dir)) {
    if (entry === "node_modules" || entry === ".next") continue;
    const full = join(dir, entry);
    if (existsSync(full) && statIsDir(full)) {
      count += countFiles(full, seen);
    } else {
      count += 1;
    }
  }
  return count;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
function statIsDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function printNextSteps(targetDir: string): void {
  console.log(`
Next steps:
  1. cd ${targetDir}
  2. npm install
  3. cp .env.example .env.local   # fill in WorkOS + FTD values
  4. npm run dev                  # http://localhost:3000

Included for zero-cost operation:
  - next.config.ts: images unoptimized (no host-side optimizer billing)
  - AuthKit auth (WorkOS, 1M MAU free): /callback, /signin, /signout
  - <ZeroCostUploader />: browser WebP compression + direct R2/B2 upload via ftd-sdk
  - /api/notify: transactional email through the FTD fallback pool
  - <InstantSearch />: client-side search over a static index (no DB egress)
  - .github/workflows/ftd-deploy.yml: one build, one deploy`);
}

/** Non-interactive path used by --yes and create-ftd-app defaults. */
export function defaultProjectName(argName?: string): string {
  return argName ?? "my-ftd-app";
}
