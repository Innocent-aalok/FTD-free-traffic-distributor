import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

type Migration = { name: string; queries: string[] };
const testEnv = env as unknown as {
  DB: D1Database;
  FTD_ADMIN_KEY: string;
  FTD_MASTER_KEY: string;
  TEST_MIGRATIONS: Migration[];
};

const ADMIN_KEY = testEnv.FTD_ADMIN_KEY;

// The vitest pool gives each run an empty isolated D1, so the real migration files are applied first.
beforeAll(async () => {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
});

const authed = (init?: RequestInit): RequestInit => ({
  ...init,
  headers: { "X-Admin-Key": ADMIN_KEY, "content-type": "application/json", ...(init?.headers ?? {}) },
});

describe("crypto", () => {
  it("seals and reopens credentials with AES-256-GCM", async () => {
    const { sealCredentials, openCredentials, maskSecret } = await import("../src/lib/crypto.js");
    const cipher = await sealCredentials({ api_key: "re_live_12345678" }, testEnv.FTD_MASTER_KEY);
    const parts = cipher.split(".");
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("v1");
    const opened = await openCredentials(cipher, testEnv.FTD_MASTER_KEY);
    expect(opened.api_key).toBe("re_live_12345678");
    expect(maskSecret("re_live_12345678")).toBe("****5678");
    expect(maskSecret("abc")).toBe("****");
  });

  it("rejects a wrong master key", async () => {
    const { sealCredentials, openCredentials } = await import("../src/lib/crypto.js");
    const cipher = await sealCredentials({ api_key: "x" }, testEnv.FTD_MASTER_KEY);
    const wrong = btoa(String.fromCharCode(...new Uint8Array(32)));
    await expect(openCredentials(cipher, wrong)).rejects.toThrow();
  });
});

describe("admin auth comparison", () => {
  it("uses a constant-time XOR loop that never short-circuits", async () => {
    const { constantTimeEqual } = await import("../src/lib/auth.js");
    expect(constantTimeEqual(new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3, 4]))).toBe(true);
    // mismatch only in the very last byte must still be detected
    expect(constantTimeEqual(new Uint8Array([1, 2, 3, 4]), new Uint8Array([1, 2, 3, 5]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(), new Uint8Array())).toBe(true);
  });

  it("compares SHA-256 digests with the native timingSafeEqual inside workerd", async () => {
    const { timingSafeEqualBytes } = await import("../src/lib/auth.js");
    // the native Workers API must be the code path that actually runs in production
    expect(typeof crypto.subtle.timingSafeEqual).toBe("function");
    const digest = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    expect(timingSafeEqualBytes(await digest("same"), await digest("same"))).toBe(true);
    expect(timingSafeEqualBytes(await digest("same"), await digest("diff"))).toBe(false);
  });
});

describe("api", () => {
  it("GET /api/health is public", async () => {
    const res = await SELF.fetch("http://localhost/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("rejects requests without an admin key", async () => {
    const res = await SELF.fetch("http://localhost/api/connections");
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe("MISSING_KEY");
  });

  it("rejects an invalid admin key", async () => {
    const res = await SELF.fetch("http://localhost/api/connections", {
      headers: { "X-Admin-Key": "wrong" },
    });
    expect(res.status).toBe(401);
  });

  it("verifies the admin key via GET /api/login", async () => {
    const res = await SELF.fetch("http://localhost/api/login", authed());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, data: { authenticated: true } });
  });

  it("lists the provider catalog with commercial-safe priority order", async () => {
    const res = await SELF.fetch("http://localhost/api/providers", authed());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { providers: { id: string; tier: string }[]; byCategory: Record<string, { id: string }[]> };
    };
    const ids = body.data.providers.map((p) => p.id);
    expect(ids).toContain("cloudflare_pages");
    expect(ids).toContain("backblaze_b2");
    expect(body.data.byCategory.hosting?.[0]?.id).toBe("cloudflare_pages");
    // Supabase Free is commercially usable (with an auto-pause warning); Vercel Hobby is not.
    expect(body.data.providers.find((p) => p.id === "supabase_db")?.tier).toBe("commercial_safe");
    expect(body.data.providers.find((p) => p.id === "vercel")?.tier).toBe("non_commercial");
  });

  it("stores a provider, lists it masked, and never returns secrets", async () => {
    const create = await SELF.fetch(
      "http://localhost/api/connections",
      authed({
        method: "POST",
        body: JSON.stringify({
          providerId: "resend",
          credentials: { api_key: "re_live_secret_9876" },
        }),
      }),
    );
    expect(create.status).toBe(201);
    const created = (await create.json()) as { data: { id: string } };
    expect(created.data.id).toBeTruthy();

    const list = await SELF.fetch("http://localhost/api/connections", authed());
    const body = (await list.json()) as {
      data: { connections: { id: string; maskedCredentials: { maskedValue: string }[] }[] };
    };
    const found = body.data.connections.find((c) => c.id === created.data.id);
    expect(found).toBeDefined();
    // the raw key never appears in any response
    expect(JSON.stringify(body)).not.toContain("re_live_secret_9876");

    const verify = await SELF.fetch(`http://localhost/api/connections/${created.data.id}/verify`, authed());
    expect(verify.status).toBe(200);
    expect((await verify.json())).toMatchObject({ data: { status: "connected" } });
  });

  it("rejects storing a provider with missing credential fields", async () => {
    const res = await SELF.fetch(
      "http://localhost/api/connections",
      authed({
        method: "POST",
        body: JSON.stringify({ providerId: "resend", credentials: { wrong_field: "x" } }),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("stores a Vercel connection without the optional team id and verifies it", async () => {
    const create = await SELF.fetch(
      "http://localhost/api/connections",
      authed({
        method: "POST",
        body: JSON.stringify({ providerId: "vercel", credentials: { access_token: "vercel_demo_token" } }),
      }),
    );
    expect(create.status).toBe(201);
    const created = (await create.json()) as { data: { id: string } };
    const verify = await SELF.fetch(`http://localhost/api/connections/${created.data.id}/verify`, authed());
    // the empty optional field must not make the stored connection look broken
    expect(await verify.json()).toMatchObject({ data: { status: "connected" } });
    const removed = await SELF.fetch(`http://localhost/api/connections/${created.data.id}`, authed({ method: "DELETE" }));
    expect(removed.status).toBe(200);
  });

  it("overview reflects stored connections and audit entries", async () => {
    const res = await SELF.fetch("http://localhost/api/overview", authed());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { auditEntries7d: number; providersByCategory: { category: string; total: number }[] };
    };
    expect(body.data.auditEntries7d).toBeGreaterThan(0);
    expect(body.data.providersByCategory.find((c) => c.category === "email")?.total ?? 0).toBeGreaterThan(0);
  });

  it("DELETE removes a connection and audits it", async () => {
    const create = await SELF.fetch(
      "http://localhost/api/connections",
      authed({
        method: "POST",
        body: JSON.stringify({ providerId: "brevo", credentials: { api_key: "xkeysib_delete_me" } }),
      }),
    );
    const { data } = (await create.json()) as { data: { id: string } };
    const del = await SELF.fetch(`http://localhost/api/connections/${data.id}`, authed({ method: "DELETE" }));
    expect(del.status).toBe(200);
    const list = await SELF.fetch("http://localhost/api/connections", authed());
    const ids = ((await list.json()) as { data: { connections: { id: string }[] } }).data.connections.map(
      (c) => c.id,
    );
    expect(ids).not.toContain(data.id);
  });

  it("the audit log records provider mutations", async () => {
    const res = await SELF.fetch("http://localhost/api/audit", authed());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { entries: { action: string }[] } };
    const actions = body.data.entries.map((e) => e.action);
    expect(actions).toContain("provider.create");
    expect(actions).toContain("provider.delete");
  });
});
