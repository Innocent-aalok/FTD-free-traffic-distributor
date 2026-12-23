import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SELF } from "cloudflare:test";
import { api, applyAllMigrations, auditActions, clearConnections, clearTables, count, fetchMock, seedConnection } from "./helpers.js";

/**
 * Scoped App API keys: the plaintext is shown once, admin routes reject app
 * keys, /api/v1 accepts them within their scope, and revoking cuts access.
 */

let appKey = "";

/** Calls any FTD route with the current app key (X-Admin-Key carries any key kind). */
async function keyed(path: string, init: { body?: unknown; method?: string } = {}): Promise<{ status: number; body: any }> {
  // SELF.fetch reaches the Worker directly and bypasses the outbound fetch mock
  const res = await SELF.fetch(`http://localhost${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "content-type": "application/json", "X-Admin-Key": appKey },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

function createKey(name: string, scopes: string[]): Promise<{ status: number; body: any }> {
  return api("/api/app-keys", { body: { name, scopes } });
}

beforeAll(async () => {
  await applyAllMigrations();
  fetchMock.install();
});

afterEach(async () => {
  await clearTables();
  await clearConnections();
  fetchMock.reset();
  appKey = "";
});

afterAll(() => fetchMock.uninstall());

describe("app key CRUD", () => {
  it("creates a key and returns the plaintext exactly once", async () => {
    const { status, body } = await createKey("mobile app", ["storage:write", "email:send"]);
    expect(status).toBe(201);
    expect(body.data.key).toMatch(/^ftd_app_[0-9a-f]{64}$/);
    expect(body.data.view).toMatchObject({
      name: "mobile app",
      keyPrefix: body.data.key.slice(0, 18),
      scopes: ["storage:write", "email:send"],
      revokedAt: null,
    });
    appKey = body.data.key;

    const list = await api("/api/app-keys");
    expect(list.status).toBe(200);
    expect(list.body.data.keys).toHaveLength(1);
    // the plaintext never appears in the list response
    expect(JSON.stringify(list.body)).not.toContain(appKey.slice(18));
    expect(list.body.data.keys[0].keyPrefix).toBe(appKey.slice(0, 18));
    expect((await auditActions()).some((a) => a === "appkey.create")).toBe(true);
  });

  it("rejects invalid scope and name inputs", async () => {
    const badScope = await api("/api/app-keys", { body: { name: "x", scopes: ["admin:all"] } });
    expect(badScope.status).toBe(400);
    const noScope = await api("/api/app-keys", { body: { name: "x", scopes: [] } });
    expect(noScope.status).toBe(400);
    expect(await count("app_api_keys")).toBe(0);
  });

  it("revokes a key so it stops authenticating", async () => {
    const created = await createKey("to revoke", ["email:send"]);
    appKey = created.body.data.key;
    const id = created.body.data.view.id;

    const revoked = await api(`/api/app-keys/${id}`, { method: "DELETE" });
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.revoked).toBe(true);
    // revoking twice is idempotent
    const again = await api(`/api/app-keys/${id}`, { method: "DELETE" });
    expect(again.status).toBe(200);
    expect(again.body.data.alreadyRevoked).toBe(true);

    const send = await keyed("/api/v1/email/send", { body: { from: "a@b.co", to: "c@d.co", subject: "hi" } });
    expect(send.status).toBe(401);
    expect(send.body.code).toBe("INVALID_APP_KEY");
    expect((await auditActions()).some((a) => a === "appkey.revoke")).toBe(true);
  });
});

describe("app key scope isolation", () => {
  it("blocks app keys from every admin route with a clear 403", async () => {
    const created = await createKey("sdk", ["storage:write", "email:send"]);
    appKey = created.body.data.key;

    for (const path of [
      "/api/connections",
      "/api/failover",
      "/api/shield",
      "/api/keepalive",
      "/api/storage/buckets",
      "/api/email/providers",
      "/api/app-keys",
      "/api/overview",
    ]) {
      const res = await keyed(path);
      expect(res.status, `${path} must reject app keys`).toBe(403);
      expect(res.body.code).toBe("APP_KEY_FORBIDDEN");
    }
    // even mutations with valid-looking params stay closed
    const del = await keyed("/api/connections/whatever", { method: "DELETE" });
    expect(del.status).toBe(403);
  });

  it("keeps the admin key working on admin routes and /api/v1", async () => {
    const probe = await api("/api/login");
    expect(probe.status).toBe(200);
    const presign = await api("/api/v1/storage/presign", { body: { filename: "a.png", contentType: "image/png", sizeBytes: 10 } });
    // no buckets configured yet: auth passed (401/403 would fail here)
    expect(presign.status).toBe(503);
    expect(presign.body.code).toBe("NO_BUCKET_HEADROOM");
  });

  it("allows an app key with storage:write to presign, blocks email without email:send", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", {
      account_id: "acct123",
      access_key_id: "AKIA-TEST",
      secret_access_key: "shhh",
      bucket: "test-bucket",
    });
    const bucket = await api("/api/storage/buckets", {
      body: { connectionId: "r2-conn", priority: 1, publicBaseUrl: "https://cdn.example.com", storageLimitBytes: 10737418240, thresholdPercent: 85 },
    });
    expect(bucket.status).toBe(201);

    const created = await createKey("uploader", ["storage:write"]);
    appKey = created.body.data.key;

    const presign = await keyed("/api/v1/storage/presign", {
      body: { filename: "photo.png", contentType: "image/png", sizeBytes: 1024, folder: "site" },
    });
    expect(presign.status).toBe(201);
    expect(presign.body.data.provider).toBe("cloudflare_r2");

    const send = await keyed("/api/v1/email/send", { body: { from: "a@b.co", to: "c@d.co", subject: "hi" } });
    expect(send.status).toBe(403);
    expect(send.body.code).toBe("FORBIDDEN_SCOPE");
  });

  it("rejects unknown app keys and missing keys", async () => {
    appKey = `ftd_app_${"0".repeat(64)}`;
    const bogus = await keyed("/api/v1/email/send", { body: { from: "a@b.co", to: "c@d.co", subject: "hi" } });
    expect(bogus.status).toBe(401);
    appKey = "";
    const none = await keyed("/api/v1/email/send", { body: { from: "a@b.co", to: "c@d.co", subject: "hi" } });
    expect(none.status).toBe(401);
    expect(none.body.code).toBe("MISSING_KEY");
  });
});
