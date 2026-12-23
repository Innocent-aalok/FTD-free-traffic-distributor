import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findTemplateDir, scaffoldProject } from "../src/commands/init.js";
import { scanLocalDir } from "../src/commands/scan.js";
import { applyFixes, patchNextConfig, planFixes } from "../src/commands/fix.js";
import { createOctokit, ensureFixBranch, openZeroCostPullRequest } from "../src/lib/github.js";
import { Octokit } from "octokit";
import { parseArgs, main } from "../src/cli.js";

/** A minimal template fixture so init tests never depend on the real template. */
function makeTemplateFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "ftd-template-"));
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "nextjs-zero-cost", version: "0.1.0", scripts: { dev: "next dev" } }, null, 2),
  );
  writeFileSync(join(dir, ".env.example"), "FTD_HUB_URL=https://your-hub.example.com\nFTD_APP_KEY=\n");
  writeFileSync(join(dir, "next.config.ts"), "export default { images: { unoptimized: true } };\n");
  writeFileSync(join(dir, "app", "page.tsx"), "export default function Page() { return <p>hi</p>; }\n");
  return dir;
}

/** A deliberately trap-ridden local project fixture. */
function makeTrapProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "ftd-project-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "next.config.js"), "module.exports = { reactStrictMode: true };\n");
  writeFileSync(join(dir, ".github", "workflows", "deploy-vercel.yml"), "name: Deploy Vercel\n");
  writeFileSync(join(dir, ".github", "workflows", "deploy-netlify.yml"), "name: Deploy Netlify\n");
  writeFileSync(
    join(dir, "src", "data.ts"),
    'export const avatar = "https://abc123.supabase.co/storage/v1/object/public/avatars/me.png";\n',
  );
  return dir;
}

function makeCleanProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "ftd-clean-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, "next.config.ts"), "export default { images: { unoptimized: true } };\n");
  writeFileSync(join(dir, ".github", "workflows", "ftd-deploy.yml"), "name: Deploy\n");
  return dir;
}

const cleanup: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ftd-test-"));
  cleanup.push(dir);
  return dir;
}

beforeEach(() => {
  process.env.FTD_TEMPLATE_PATH = makeTemplateFixture();
});
afterEach(() => {
  delete process.env.FTD_TEMPLATE_PATH;
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("init (create-ftd-app)", () => {
  it("copies the template, renames the project and keeps .env.example", () => {
    const target = tempDir();
    const result = scaffoldProject({ projectName: "my-shop", targetDir: join(target, "app") });
    expect(result.filesCopied).toBeGreaterThanOrEqual(4);
    const pkg = JSON.parse(readFileSync(join(target, "app", "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("my-shop");
    expect(readFileSync(join(target, "app", "next.config.ts"), "utf8")).toContain("unoptimized: true");
    expect(existsSync(join(target, "app", ".env.example"))).toBe(true);
    expect(existsSync(join(target, "app", "app", "page.tsx"))).toBe(true);
    // no lockfile leaks from the fixture
    expect(existsSync(join(target, "app", "package-lock.json"))).toBe(false);
  });

  it("writes env overrides into .env.example", () => {
    const target = tempDir();
    scaffoldProject({ projectName: "x", targetDir: join(target, "app"), envExample: { FTD_HUB_URL: "https://hub.mine.dev" } });
    const env = readFileSync(join(target, "app", ".env.example"), "utf8");
    expect(env).toContain("FTD_HUB_URL=https://hub.mine.dev");
  });

  it("finds the real repo template", () => {
    delete process.env.FTD_TEMPLATE_PATH;
    // resolved from src/: ../../../templates/nextjs-zero-cost -> <repo>/templates/...
    expect(findTemplateDir()).toMatch(/templates[\\/]+nextjs-zero-cost/);
  });

  it("runs `ftd init --yes` end to end", async () => {
    const target = tempDir();
    const cwd = process.cwd();
    process.chdir(target);
    try {
      const code = await main(["init", "cli-app", "--yes"]);
      expect(code).toBe(0);
      const pkg = JSON.parse(readFileSync(join(target, "cli-app", "package.json"), "utf8")) as { name: string };
      expect(pkg.name).toBe("cli-app");
    } finally {
      process.chdir(cwd);
    }
  });

  it("parses flags and positionals", () => {
    const parsed = parseArgs(["fix", "--github=acme/site", "--dry-run"]);
    expect(parsed).toEqual({ command: "fix", positional: [], flags: { github: "acme/site", "dry-run": true } });
  });
});

describe("scan (local)", () => {
  it("finds the traps in a trap-ridden project", () => {
    const dir = makeTrapProject();
    const { result, facts } = scanLocalDir(dir);
    expect(facts.nextConfig).toContain("reactStrictMode");
    expect(facts.workflows).toEqual(["deploy-netlify.yml", "deploy-vercel.yml"]); // readdir order, sorted
    expect(facts.storageRefs[0]).toContain("supabase.co/storage/v1/object/public/");
    const byId = Object.fromEntries(result.items.map((i) => [i.id, i.severity]));
    expect(byId.repo_next_config).toBe("warning");
    expect(byId.repo_workflows).toBe("warning");
    expect(byId.supabase_storage_egress).toBe("critical");
    expect(result.supabaseToR2Script).toBeTruthy();
    expect(result.score).toBeLessThan(100);
  });

  it("scores a clean project 100", () => {
    const dir = makeCleanProject();
    const { result } = scanLocalDir(dir);
    expect(result.score).toBe(100);
    expect(result.supabaseToR2Script).toBeNull();
  });
});

describe("fix (local)", () => {
  it("patches next.config safely in common shapes", () => {
    const patchedTs = patchNextConfig("const nextConfig: NextConfig = {\n  reactStrictMode: true,\n};\n");
    expect(patchedTs).toContain("images: { unoptimized: true },");
    expect(patchedTs).toContain("reactStrictMode: true,");
    const patchedJs = patchNextConfig("module.exports = { reactStrictMode: true };\n");
    expect(patchedJs).toContain("images: { unoptimized: true },");
    // already fixed / has an images key / unpatchable shape
    expect(patchNextConfig("export default { images: { unoptimized: true } };")).toBeNull();
    expect(patchNextConfig("export default { images: { formats: ['avif'] } };")).toBeNull();
    expect(patchNextConfig("import config from './config';\nexport default config;\n")).toBeNull();
  });

  it("plans create/patch operations for the trap project", () => {
    const dir = makeTrapProject();
    const { result, facts } = scanLocalDir(dir);
    const operations = planFixes(dir, result, facts);
    const paths = operations.map((op) => op.path);
    expect(paths).toContain("next.config.js");
    expect(paths).toContain(".github/workflows/ftd-deploy.yml");
    expect(paths).toContain("scripts/migrate-supabase-to-r2.mjs");
  });

  it("dry-run writes nothing", () => {
    const dir = makeTrapProject();
    const { result, facts } = scanLocalDir(dir);
    const operations = planFixes(dir, result, facts);
    const before = readFileSync(join(dir, "next.config.js"), "utf8");
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    applyFixes(dir, operations, true);
    consoleSpy.mockRestore();
    expect(readFileSync(join(dir, "next.config.js"), "utf8")).toBe(before);
    expect(existsSync(join(dir, ".github", "workflows", "ftd-deploy.yml"))).toBe(false);
  });

  it("applies every fix when not in dry-run", () => {
    const dir = makeTrapProject();
    const { result, facts } = scanLocalDir(dir);
    const operations = planFixes(dir, result, facts);
    applyFixes(dir, operations, false);
    expect(readFileSync(join(dir, "next.config.js"), "utf8")).toContain("images: { unoptimized: true },");
    expect(readFileSync(join(dir, ".github", "workflows", "ftd-deploy.yml"), "utf8")).toContain("wrangler-action");
    expect(readFileSync(join(dir, "scripts", "migrate-supabase-to-r2.mjs"), "utf8")).toContain("aws4fetch");
    // a second plan now finds nothing to change
    const { result: rescanned } = scanLocalDir(dir);
    const second = planFixes(dir, rescanned, { workflows: readdirSync(join(dir, ".github", "workflows")), storageRefs: [] });
    expect(second.filter((op) => op.kind !== "note")).toHaveLength(0);
  });
});

describe("fix --github (octokit Auto-PR, mocked HTTP)", () => {
  type Route = { method: string; url: string; reply: (init: { method: string; url: string; body: string }) => { status: number; body: unknown } };
  const routes: Route[] = [];
  const calls: Array<{ method: string; url: string; body: string }> = [];
  let mockFetch: typeof fetch;

  beforeEach(() => {
    routes.length = 0;
    calls.length = 0;
    mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const call = { method: init?.method ?? "GET", url, body: typeof init?.body === "string" ? init.body : "" };
      calls.push(call);
      const route = routes.find((r) => r.method === call.method && url.startsWith(r.url));
      if (!route) throw new Error(`unexpected fetch ${call.method} ${url}`);
      const reply = route.reply(call);
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    vi.stubGlobal("fetch", mockFetch);
  });

  function mockGithubFlow() {
    routes.push({
      method: "GET",
      url: "https://api.github.com/repos/acme/site/git/ref/heads%2Fmain",
      reply: () => ({ status: 200, body: { ref: "refs/heads/main", node_id: "n1", url: "u", object: { sha: "abc123", type: "commit" } } }),
    });
    routes.push({
      method: "POST",
      url: "https://api.github.com/repos/acme/site/git/refs",
      reply: () => ({ status: 201, body: { ref: "refs/heads/ftd/zero-cost-fixes", object: { sha: "abc123" } } }),
    });
    routes.push({
      method: "PUT",
      url: "https://api.github.com/repos/acme/site/contents/",
      reply: () => ({ status: 200, body: { content: { name: "file" } } }),
    });
    routes.push({
      method: "POST",
      url: "https://api.github.com/repos/acme/site/pulls",
      reply: () => ({ status: 201, body: { number: 7, html_url: "https://github.com/acme/site/pull/7" } }),
    });
  }

  it("creates the branch, commits the files and opens the PR", async () => {
    mockGithubFlow();
    const octokit = createOctokit("ghp_test", mockFetch);
    const branch = await ensureFixBranch(octokit, "acme", "site", "main");
    expect(branch).toBe("ftd/zero-cost-fixes");

    const pr = await openZeroCostPullRequest({
      octokit,
      owner: "acme",
      repo: "site",
      baseBranch: "main",
      files: [
        { path: "next.config.ts", content: "export default { images: { unoptimized: true } };\n" },
        { path: ".github/workflows/ftd-deploy.yml", content: "name: Deploy\n" },
      ],
      prBody: "## FTD zero-cost fixes\n- images unoptimized\n- single-build workflow",
    });

    expect(pr.prUrl).toBe("https://github.com/acme/site/pull/7");
    expect(pr.files).toEqual(["next.config.ts", ".github/workflows/ftd-deploy.yml"]);

    // branch created once by the explicit ensureFixBranch call; the PR flow
    // re-runs ensure and silently reuses the existing branch (422 -> reuse)
    const refPosts = calls.filter((c) => c.method === "POST" && c.url.endsWith("/git/refs"));
    expect(refPosts).toHaveLength(2);
    expect(JSON.parse(refPosts[0]!.body)).toMatchObject({ ref: "refs/heads/ftd/zero-cost-fixes", sha: "abc123" });
    // every file committed with base64 content
    const puts = calls.filter((c) => c.method === "PUT" && c.url.includes("/contents/"));
    expect(puts).toHaveLength(2);
    const putBody = JSON.parse(puts[0]!.body) as { content: string; branch: string; message: string };
    expect(putBody.branch).toBe("ftd/zero-cost-fixes");
    expect(putBody.message).toContain("FTD");
    expect(Buffer.from(putBody.content, "base64").toString("utf8")).toContain("unoptimized: true");
    // the PR body explains the fixes
    const prBody = JSON.parse(calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))!.body) as { body: string; head: string; base: string };
    expect(prBody.head).toBe("ftd/zero-cost-fixes");
    expect(prBody.base).toBe("main");
    expect(prBody.body).toContain("unoptimized");
  });

  it("reuses an existing fix branch (422)", async () => {
    routes.push({
      method: "GET",
      url: "https://api.github.com/repos/acme/site/git/ref/heads%2Fmain",
      reply: () => ({ status: 200, body: { object: { sha: "abc123" } } }),
    });
    routes.push({
      method: "POST",
      url: "https://api.github.com/repos/acme/site/git/refs",
      reply: () => ({ status: 422, body: { message: "Reference already exists" } }),
    });
    const octokit = new Octokit({ auth: "ghp_test", request: { fetch: mockFetch } });
    const branch = await ensureFixBranch(octokit, "acme", "site", "main");
    expect(branch).toBe("ftd/zero-cost-fixes");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });
});
