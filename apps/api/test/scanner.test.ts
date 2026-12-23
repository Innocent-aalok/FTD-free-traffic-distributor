import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { api, applyAllMigrations, auditActions, clearConnections, clearTables, count, fetchMock, testEnv } from "./helpers.js";

/**
 * Site & repo scanner: live URL traps (Vercel image optimizer, Supabase
 * egress, missing edge cache, Hobby ToS, raw media), GitHub repo inspection
 * against a stand-in API, history persistence and error handling.
 */

const GH = "http://github-standin.test";
const TRAP_HTML = `<html>
  <img src="/_next/image?url=%2Fhero.jpg&w=1080" />
  <img src="/_next/image?url=%2Fphoto.jpg&w=1080" />
  <img src="https://abc123.supabase.co/storage/v1/object/public/media/banner.png" />
  <img src="https://cdn.example.com/old-logo.bmp" />
</html>`;

function base64(text: string): string {
  return btoa(text);
}

beforeAll(async () => {
  await applyAllMigrations();
  testEnv.FTD_SCANNER_GITHUB_URL = GH;
  fetchMock.install();
});

afterEach(async () => {
  await clearTables();
  await clearConnections();
  fetchMock.reset();
});

afterAll(() => fetchMock.uninstall());

describe("POST /api/scanner/scan", () => {
  it("requires a url or a repo", async () => {
    const res = await api("/api/scanner/scan", { body: {} });
    expect(res.status).toBe(400);
  });

  it("rejects app keys on the scanner routes", async () => {
    const created = await api("/api/app-keys", { body: { name: "scankey", scopes: ["storage:write"] } });
    const key = created.body.data.key as string;
    // SELF.fetch reaches the Worker directly and bypasses the outbound fetch mock
    const res = await SELF.fetch("http://localhost/api/scanner/scan", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ url: "https://x.example.com" }),
    });
    expect(res.status).toBe(403);
  });

  it("flags every trap on a Vercel-hosted page and returns the R2 migration script", async () => {
    fetchMock.on("GET", "https://trap.example.com/", {
      status: 200,
      headers: {
        "content-type": "text/html",
        server: "Vercel",
        "x-vercel-id": "fra1::abcdef",
        "cache-control": "private, no-store",
      },
      body: TRAP_HTML,
    });

    const { status, body } = await api("/api/scanner/scan", { body: { url: "https://trap.example.com/" } });
    expect(status).toBe(201);
    const data = body.data;
    expect(data.url).toBe("https://trap.example.com/");
    expect(data.score).toBeLessThanOrEqual(50);

    const byId = Object.fromEntries(data.items.map((i: { id: string; severity: string }) => [i.id, i.severity]));
    expect(byId.vercel_image_optimization).toBe("critical");
    expect(byId.supabase_storage_egress).toBe("critical");
    expect(byId.edge_caching).toBe("warning");
    expect(byId.commercial_safe_host).toBe("warning");
    expect(byId.uncompressed_media).toBe("warning");
    expect(data.items.find((i: { id: string }) => i.id === "supabase_storage_egress").fixSnippet).toContain("migrate-supabase-to-r2.mjs");

    expect(data.supabaseToR2Script).toBeTruthy();
    expect(data.supabaseToR2Script).toContain("aws4fetch");
    expect(data.supabaseToR2Script).toContain("r2.cloudflarestorage.com");

    expect(await count("site_scans")).toBe(1);
    expect((await auditActions()).some((a) => a === "scanner.scan")).toBe(true);
  });

  it("scores a clean, cached, commercial-safe site 100 with no script", async () => {
    fetchMock.on("GET", "https://fast.example.com/", {
      status: 200,
      headers: { "content-type": "text/html", server: "cloudflare", "cf-cache-status": "HIT", "cache-control": "public, max-age=3600" },
      body: '<html><img src="/hero.webp" /><img src="/photo.avif" /></html>',
    });
    const { status, body } = await api("/api/scanner/scan", { body: { url: "https://fast.example.com/" } });
    expect(status).toBe(201);
    expect(body.data.score).toBe(100);
    expect(body.data.supabaseToR2Script).toBeNull();
    expect(body.data.items.every((i: { severity: string }) => i.severity === "ok")).toBe(true);
  });

  it("inspects a GitHub repo: next.config contents and workflow listing", async () => {
    fetchMock.on("GET", `${GH}/repos/acme/site/contents/`, {
      status: 200,
      body: [
        { name: "package.json", type: "file" },
        { name: "next.config.ts", type: "file" },
      ],
    });
    fetchMock.on("GET", `${GH}/repos/acme/site/contents/next.config.ts`, {
      status: 200,
      body: { name: "next.config.ts", type: "file", encoding: "base64", content: base64("export default { images: { unoptimized: true } };") },
    });
    fetchMock.on("GET", `${GH}/repos/acme/site/contents/.github/workflows`, {
      status: 200,
      body: [
        { name: "deploy-vercel.yml", type: "file" },
        { name: "deploy-netlify.yml", type: "file" },
      ],
    });

    const { status, body } = await api("/api/scanner/scan", { body: { repo: "acme/site", githubToken: "ghp_demo_token" } });
    expect(status).toBe(201);
    expect(body.data.repo).toBe("acme/site");
    expect(body.data.url).toBeNull();
    const byId = Object.fromEntries(body.data.items.map((i: { id: string; severity: string }) => [i.id, i.severity]));
    expect(byId.repo_next_config).toBe("ok"); // unoptimized: true present
    expect(byId.repo_workflows).toBe("warning"); // two deploy pipelines
    expect(body.data.items.find((i: { id: string }) => i.id === "repo_workflows").finding).toContain("2 deploy workflows");

    // the token went to the GitHub API (and only there)
    const ghCall = fetchMock.calls.find((c) => c.url.startsWith(GH))!;
    expect(ghCall.headers.authorization).toBe("Bearer ghp_demo_token");
    // no page fetch happened
    expect(fetchMock.calls.filter((c) => !c.url.startsWith(GH))).toHaveLength(0);
  });

  it("treats a missing next.config as a fixable warning", async () => {
    fetchMock.on("GET", `${GH}/repos/acme/empty/contents/`, {
      status: 200,
      body: [{ name: "package.json", type: "file" }],
    });
    fetchMock.on("GET", `${GH}/repos/acme/empty/contents/.github/workflows`, { status: 404, body: { message: "Not Found" } });

    const { body } = await api("/api/scanner/scan", { body: { repo: "acme/empty" } });
    const config = body.data.items.find((i: { id: string }) => i.id === "repo_next_config");
    expect(config.severity).toBe("warning");
    expect(config.autoFixable).toBe(true);
    const workflows = body.data.items.find((i: { id: string }) => i.id === "repo_workflows");
    expect(workflows.severity).toBe("warning");
    expect(workflows.finding).toContain("No deploy workflow");
  });

  it("surfaces GitHub API errors as 502 GITHUB_API_FAILED", async () => {
    fetchMock.on("GET", `${GH}/repos/acme/private/contents/`, { status: 404, body: { message: "Not Found" } });
    const { status, body } = await api("/api/scanner/scan", { body: { repo: "acme/private" } });
    expect(status).toBe(502);
    expect(body.code).toBe("GITHUB_API_FAILED");
    expect(body.error).toContain("404");
  });

  it("surfaces unreachable pages as 502 SCANNER_FETCH_FAILED", async () => {
    // no route registered: the fetch mock throws -> the scanner wraps it
    const { status, body } = await api("/api/scanner/scan", { body: { url: "https://dead.example.com/" } });
    expect(status).toBe(502);
    expect(body.code).toBe("SCANNER_FETCH_FAILED");
    expect(await count("site_scans")).toBe(0); // failed scans are not recorded
  });
});

describe("GET /api/scanner/history", () => {
  it("lists past scans newest first with per-severity counts", async () => {
    fetchMock.on("GET", "https://trap.example.com/", {
      status: 200,
      headers: { server: "Vercel", "x-vercel-id": "fra1", "cache-control": "private" },
      body: TRAP_HTML,
    });
    fetchMock.on("GET", "https://fast.example.com/", {
      status: 200,
      headers: { server: "cloudflare", "cf-cache-status": "HIT", "cache-control": "public" },
      body: "<html></html>",
    });
    await api("/api/scanner/scan", { body: { url: "https://trap.example.com/" } });
    await api("/api/scanner/scan", { body: { url: "https://fast.example.com/" } });

    const { status, body } = await api("/api/scanner/history");
    expect(status).toBe(200);
    expect(body.data.scans).toHaveLength(2);
    const [latest, first] = body.data.scans;
    expect(latest.score).toBe(100);
    expect(first.score).toBeLessThan(100);
    expect(first.criticalCount).toBe(2);
    expect(first.warningCount).toBe(3);
    expect(first.hasR2Script).toBe(true);
    expect(latest.hasR2Script).toBe(false);
    // newest first
    expect(latest.id).toBeGreaterThan(first.id);
  });

  it("returns an empty list before the first scan", async () => {
    const { status, body } = await api("/api/scanner/history");
    expect(status).toBe(200);
    expect(body.data.scans).toEqual([]);
  });
});
