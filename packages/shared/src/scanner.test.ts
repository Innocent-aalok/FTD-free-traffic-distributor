import { describe, expect, it } from "vitest";
import { analyzeSite, buildSupabaseToR2Script, NEXT_CONFIG_SNIPPET, type ScanCheckInput } from "./scanner.js";

const NOW = "2026-12-22T10:00:00.000Z";

function scan(input: ScanCheckInput) {
  return analyzeSite(input, NOW);
}

describe("analyzeSite - URL checks", () => {
  it("flags the Vercel image optimization trap as critical with a real fix", () => {
    const result = scan({
      url: "https://trap.example.com",
      html: '<img src="/_next/image?url=%2Fhero.jpg&w=1080" /><img src="/_next/image?url=b&w=1080" />',
      headers: { server: "Vercel" },
    });
    const item = result.items.find((i) => i.id === "vercel_image_optimization")!;
    expect(item.severity).toBe("critical");
    expect(item.finding).toContain("2 time(s)");
    expect(item.fixSnippet).toContain("unoptimized: true");
    expect(item.autoFixable).toBe(true);
    // two criticals (image trap + ... only one here) - score math below
    expect(result.score).toBeLessThan(100);
  });

  it("flags Supabase storage egress and generates the R2 migration script", () => {
    const result = scan({
      url: "https://shop.example.com",
      html: '<img src="https://abc123.supabase.co/storage/v1/object/public/avatars/me.webp" />',
      headers: { server: "cloudflare", "cf-cache-status": "HIT", "cache-control": "public, max-age=300" },
    });
    const item = result.items.find((i) => i.id === "supabase_storage_egress")!;
    expect(item.severity).toBe("critical");
    expect(result.supabaseToR2Script).toBeTruthy();
    expect(result.supabaseToR2Script!).toContain("aws4fetch");
    expect(result.supabaseToR2Script!).toContain("/storage/v1/object/list/public");
    expect(result.supabaseToR2Script!).toContain("r2.cloudflarestorage.com");
    // one critical (25) -> score 75 with all other checks ok
    expect(result.score).toBe(75);
  });

  it("warns when the site is not proxied through Cloudflare", () => {
    const result = scan({ url: "https://plain.example.com", html: "<p>hi</p>", headers: { server: "nginx" } });
    const item = result.items.find((i) => i.id === "edge_caching")!;
    expect(item.severity).toBe("warning");
    expect(item.finding).toContain("nginx");
    expect(item.fixSnippet).toContain("Auto-Shield");
  });

  it("warns on private Cache-Control behind Cloudflare", () => {
    const result = scan({
      url: "https://app.example.com",
      html: "",
      headers: { server: "cloudflare", "cf-cache-status": "DYNAMIC", "cache-control": "private, no-store" },
    });
    const item = result.items.find((i) => i.id === "edge_caching")!;
    expect(item.severity).toBe("warning");
    expect(item.finding).toContain("private");
  });

  it("passes the edge-caching check for a proxied, cacheable page", () => {
    const result = scan({
      url: "https://fast.example.com",
      html: "",
      headers: { server: "cloudflare", "cf-cache-status": "HIT", "cache-control": "public, max-age=3600" },
    });
    expect(result.items.find((i) => i.id === "edge_caching")!.severity).toBe("ok");
    expect(result.items.find((i) => i.id === "commercial_safe_host")!.severity).toBe("ok");
    expect(result.score).toBe(100);
    expect(result.items.every((i) => i.severity === "ok")).toBe(true);
  });

  it("warns about Vercel Hobby commercial-use ToS via x-vercel-id", () => {
    const result = scan({ url: "https://app.example.com", html: "", headers: { server: "Vercel", "x-vercel-id": "fra1::abc" } });
    const item = result.items.find((i) => i.id === "commercial_safe_host")!;
    expect(item.severity).toBe("warning");
    expect(item.finding).toContain("Hobby");
    expect(item.fixSnippet).toContain("Cloudflare Pages");
  });

  it("flags raw png/jpg/bmp media but not webp/avif/svg", () => {
    const result = scan({
      url: "https://blog.example.com",
      html: '<img src="https://cdn.example.com/hero.png" /><img src="https://cdn.example.com/photo.bmp" /><img src="https://cdn.example.com/small.webp" /><img src="https://cdn.example.com/next.avif" />',
      headers: { server: "cloudflare", "cf-cache-status": "HIT", "cache-control": "public" },
    });
    const item = result.items.find((i) => i.id === "uncompressed_media")!;
    expect(item.severity).toBe("warning");
    expect(item.finding).toContain("2 raw");
    expect(result.items.find((i) => i.id === "commercial_safe_host")!.severity).toBe("ok");
  });
});

describe("analyzeSite - repo checks", () => {
  it("reports a missing next.config as auto-fixable warning", () => {
    const result = scan({ repo: { nextConfig: null, workflows: ["deploy.yml"], storageRefs: [] } });
    const item = result.items.find((i) => i.id === "repo_next_config")!;
    expect(item.severity).toBe("warning");
    expect(item.autoFixable).toBe(true);
    expect(result.items.find((i) => i.id === "repo_workflows")!.severity).toBe("ok");
    expect(result.url).toBeNull();
  });

  it("warns when next.config lacks unoptimized:true even with an ok workflow", () => {
    const result = scan({ repo: { nextConfig: 'const cfg = { images: {} };', workflows: ["deploy-vercel.yml", "deploy-netlify.yml"], storageRefs: [] } });
    expect(result.items.find((i) => i.id === "repo_next_config")!.severity).toBe("warning");
    const workflows = result.items.find((i) => i.id === "repo_workflows")!;
    expect(workflows.severity).toBe("warning");
    expect(workflows.finding).toContain("2 deploy workflows");
  });

  it("supabase references in repo files trigger the migration script", () => {
    const result = scan({
      repo: {
        nextConfig: "export default { images: { unoptimized: true } };",
        workflows: ["deploy.yml"],
        storageRefs: ["https://proj.supabase.co/storage/v1/object/public/uploads/a.png"],
      },
    });
    const item = result.items.find((i) => i.id === "supabase_storage_egress")!;
    expect(item.severity).toBe("critical");
    expect(item.finding).toContain("(found in the repo)");
    expect(result.supabaseToR2Script).toContain("/storage/v1/object/list/public");
    // critical(25) + no next.config trap here (config is fine) -> 75
    expect(result.score).toBe(75);
  });

  it("scoring never goes below zero for a disaster site", () => {
    const result = scan({
      url: "https://worst.example.com",
      html: '<img src="/_next/image?url=x&w=1" /><img src="https://x.supabase.co/storage/v1/object/public/a.png" /><img src="https://x/b.png" />',
      headers: { server: "Vercel", "x-vercel-id": "iad1", "cache-control": "private" },
      repo: { nextConfig: "export default {}", workflows: ["a.yml", "b.yml"], storageRefs: [] },
    });
    expect(result.score).toBe(0);
    expect(result.items.filter((i) => i.severity === "critical").length).toBeGreaterThanOrEqual(2);
  });
});

describe("buildSupabaseToR2Script", () => {
  it("embeds the found example URLs as comments and stays runnable", () => {
    const script = buildSupabaseToR2Script(["https://abc.supabase.co/storage/v1/object/public/media/a.png"]);
    expect(script).toContain("//   https://abc.supabase.co/storage/v1/object/public/media/a.png");
    expect(script).toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(script).not.toContain("undefined");
  });
});

describe("NEXT_CONFIG_SNIPPET", () => {
  it("is a valid-looking next.config.ts with unoptimized images", () => {
    expect(NEXT_CONFIG_SNIPPET).toContain("images: { unoptimized: true }");
    expect(NEXT_CONFIG_SNIPPET).toContain("next.config.ts");
  });
});
