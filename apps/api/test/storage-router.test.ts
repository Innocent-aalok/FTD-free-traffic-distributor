import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { api, applyAllMigrations, auditActions, clearConnections, clearTables, count, fetchMock, GB, seedConnection, testEnv } from "./helpers.js";

/**
 * Multi-bucket storage router: SigV4 presigned PUTs for R2/B2 (aws4fetch),
 * Cloudinary signed form fields, Supabase signed upload URLs, automatic bucket
 * switching at the threshold, idempotent confirm accounting and the summary.
 */
const R2_CREDS = {
  account_id: "acct123",
  access_key_id: "r2-key-id",
  secret_access_key: "r2-secret",
  bucket: "r2-bucket",
};
const B2_CREDS = {
  key_id: "b2-key-id",
  application_key: "b2-secret",
  bucket: "b2-bucket",
};
const CLOUDINARY_CREDS = { cloud_name: "my-cloud", api_key: "123456789", api_secret: "cl-secret" };
const SUPABASE_CREDS = { url: "https://proj.supabase.co", service_role_key: "sb-secret", bucket: "uploads" };

async function addBucket(connectionId: string, overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api("/api/storage/buckets", {
    body: {
      connectionId,
      priority: 1,
      publicBaseUrl: `https://cdn.example.com/${connectionId}`,
      storageLimitBytes: 10 * GB,
      thresholdPercent: 85,
      ...overrides,
    },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
}

beforeAll(async () => {
  await applyAllMigrations();
  fetchMock.install();
});

afterEach(async () => {
  await clearTables();
  await clearConnections();
  fetchMock.reset();
});

afterAll(() => fetchMock.uninstall());

describe("bucket registry", () => {
  it("rejects non-storage connections", async () => {
    await seedConnection("vercel-1", "vercel", { access_token: "tok" });
    const res = await api("/api/storage/buckets", { body: { connectionId: "vercel-1", priority: 1, publicBaseUrl: "https://x.example.com" } });
    expect(res.status).toBe(400);
  });

  it("creates, updates, lists and deletes buckets", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", R2_CREDS);
    const created = await addBucket("r2-conn", { label: "primary" });
    expect(created).toMatchObject({ providerId: "cloudflare_r2", priority: 1, enabled: true, storageUsedBytes: 0, classAUsed: 0 });

    const patched = await api(`/api/storage/buckets/${created.id}`, { method: "PATCH", body: { priority: 3, enabled: false, storageLimitBytes: 5 * GB } });
    expect(patched.status).toBe(200);
    expect(patched.body.data).toMatchObject({ priority: 3, enabled: false, storageLimitBytes: 5 * GB, label: "primary" });

    const summary = await api("/api/storage/summary");
    expect(summary.status).toBe(200);
    expect(summary.body.data.pool).toMatchObject({ totalBuckets: 1, enabledBuckets: 0, storageUsedBytes: 0, classAUsed: 0 });

    const del = await api(`/api/storage/buckets/${created.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await count("storage_buckets")).toBe(0);
    expect(await count("upload_intents")).toBe(0);
  });
});

describe("presign per provider", () => {
  it("signs an R2 PUT with SigV4 query parameters and records a pending intent", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", R2_CREDS);
    const bucket = await addBucket("r2-conn");

    const { status, body } = await api("/api/v1/storage/presign", {
      body: { filename: "photo.png", contentType: "image/png", sizeBytes: 2048, folder: "site" },
    });
    expect(status).toBe(201);
    const data = body.data;
    expect(data).toMatchObject({ provider: "cloudflare_r2", bucketId: bucket.id, expiresInSec: 600 });
    expect(data.objectKey).toMatch(/^site\/[0-9a-f]{8}-photo\.png$/);
    expect(data.publicUrl).toBe(`https://cdn.example.com/r2-conn/${data.objectKey}`);

    const url = new URL(data.upload.url);
    expect(url.host).toBe("acct123.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/r2-bucket/${data.objectKey}`);
    // SigV4 query signing (aws4fetch): algorithm, scoped credential, date, expiry, signature
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(url.searchParams.get("X-Amz-Credential")).toContain("/auto/s3/aws4_request");
    expect(url.searchParams.get("X-Amz-Credential")?.split("/")[0]).toBe("r2-key-id");
    expect(url.searchParams.get("X-Amz-Date")).toMatch(/^\d{8}T\d{6}Z$/);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // presigning is local computation: no outbound request may be sent
    expect(fetchMock.calls).toHaveLength(0);

    const intent = await testEnv.DB.prepare("SELECT status, size_bytes, bucket_id FROM upload_intents WHERE id = ?")
      .bind(data.uploadId)
      .first<{ status: string; size_bytes: number; bucket_id: string }>();
    expect(intent).toMatchObject({ status: "pending", size_bytes: 2048, bucket_id: bucket.id });
    // no secrets in the response
    expect(JSON.stringify(data)).not.toContain("r2-secret");
  });

  it("signs a Backblaze B2 PUT against the regional S3 endpoint", async () => {
    await seedConnection("b2-conn", "backblaze_b2", B2_CREDS);
    const bucket = await addBucket("b2-conn", { s3Region: "eu-central-003" });
    const { body } = await api("/api/v1/storage/presign", { body: { filename: "clip.mp4", contentType: "video/mp4", sizeBytes: 5000 } });

    const url = new URL(body.data.upload.url);
    expect(url.host).toBe("s3.eu-central-003.backblazeb2.com");
    expect(url.pathname).toBe(`/b2-bucket/${body.data.objectKey}`);
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Credential")).toContain("b2-key-id");
    void bucket;
  });

  it("builds Cloudinary signed form fields with a verifiable SHA-1 signature", async () => {
    await seedConnection("cl-conn", "cloudinary", CLOUDINARY_CREDS);
    await addBucket("cl-conn");

    const { body } = await api("/api/v1/storage/presign", { body: { filename: "hero.jpg", contentType: "image/jpeg", sizeBytes: 3000 } });
    expect(body.data.upload.method).toBe("POST");
    expect(body.data.upload.url).toBe("https://api.cloudinary.com/v1_1/my-cloud/auto/upload");
    const fields = body.data.upload.formFields;
    expect(fields.api_key).toBe("123456789");
    expect(fields.public_id).toBe(body.data.objectKey);
    expect(fields.timestamp).toMatch(/^\d{10}$/);
    // Cloudinary signature: SHA-1 of sorted `k=v` pairs joined with & + api_secret
    const toSign = `public_id=${fields.public_id}&timestamp=${fields.timestamp}${CLOUDINARY_CREDS.api_secret}`;
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(toSign));
    const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(fields.signature).toBe(expected);
    expect(JSON.stringify(fields)).not.toContain(CLOUDINARY_CREDS.api_secret);
  });

  it("fetches a Supabase signed upload URL with the service-role key", async () => {
    await seedConnection("sb-conn", "supabase_storage", SUPABASE_CREDS);
    await addBucket("sb-conn");
    // the object key contains a random upload id, so only the prefix is fixed
    fetchMock.on("POST", "https://proj.supabase.co/storage/v1/object/upload/sign/uploads/*", {
      status: 200,
      body: { url: "/storage/v1/object/upload/sign/uploads/fake-key?token=tok123" },
    });

    const { body } = await api("/api/v1/storage/presign", { body: { filename: "doc.pdf", contentType: "application/pdf", sizeBytes: 4096 } });
    const signCall = fetchMock.calls.find((c) => c.method === "POST" && c.url.includes("/object/upload/sign/"));
    expect(signCall?.url).toContain("https://proj.supabase.co/storage/v1/object/upload/sign/uploads/");
    expect(signCall?.headers.authorization).toBe("Bearer sb-secret");

    const data = body.data;
    expect(data.upload.method).toBe("PUT");
    expect(data.upload.url).toContain("https://proj.supabase.co/storage/v1/object/upload/sign/uploads/");
    expect(data.upload.url).toContain("token=");
    expect(data.upload.headers).toMatchObject({ "x-upsert": "true", "content-type": "application/pdf" });
    expect(data.expiresInSec).toBe(7200);
    expect(JSON.stringify(data)).not.toContain("sb-secret");
  });
});

describe("bucket selection and confirmation", () => {
  async function seedTwoBuckets() {
    await seedConnection("r2-conn", "cloudflare_r2", R2_CREDS);
    await seedConnection("b2-conn", "backblaze_b2", B2_CREDS);
    const r2 = await addBucket("r2-conn", { priority: 1 });
    const b2 = await addBucket("b2-conn", { priority: 2 });
    return { r2, b2 };
  }

  it("auto-switches to the next bucket once the primary crosses the threshold", async () => {
    const { r2, b2 } = await seedTwoBuckets();
    // push R2 to 90% of its 10 GB limit: over the 85% switch threshold
    await testEnv.DB.prepare("UPDATE storage_buckets SET storage_used_bytes = ? WHERE id = ?").bind(9 * GB, r2.id).run();

    const { body } = await api("/api/v1/storage/presign", { body: { filename: "spill.zip", contentType: "application/zip", sizeBytes: 1024 } });
    expect(body.data.bucketId).toBe(b2.id);
    expect(body.data.provider).toBe("backblaze_b2");
  });

  it("switches when the file would not fit under the storage limit", async () => {
    const { r2, b2 } = await seedTwoBuckets();
    await testEnv.DB.prepare("UPDATE storage_buckets SET storage_used_bytes = ? WHERE id = ?").bind((10 * GB) - 2048, r2.id).run();
    const { body } = await api("/api/v1/storage/presign", { body: { filename: "big.zip", contentType: "application/zip", sizeBytes: 4096 } });
    expect(body.data.bucketId).toBe(b2.id);
  });

  it("returns 503 when no bucket has headroom", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", R2_CREDS);
    const bucket = await addBucket("r2-conn", { egressLimitBytes: GB });
    // egress is at its limit: over the threshold, so nothing is selectable
    await testEnv.DB.prepare("UPDATE storage_buckets SET egress_used_bytes = ? WHERE id = ?").bind(GB, bucket.id).run();

    const res = await api("/api/v1/storage/presign", { body: { filename: "x.bin", contentType: "application/octet-stream", sizeBytes: 1 } });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("NO_BUCKET_HEADROOM");
  });

  it("confirms once: counters move exactly one step even on repeated confirms", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", R2_CREDS);
    const bucket = await addBucket("r2-conn");
    const presign = await api("/api/v1/storage/presign", { body: { filename: "photo.png", contentType: "image/png", sizeBytes: 1000 } });
    const uploadId = presign.body.data.uploadId;

    const first = await api("/api/v1/storage/confirm", { body: { uploadId, actualBytes: 1200 } });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: "confirmed", alreadyConfirmed: false, publicUrl: presign.body.data.publicUrl });

    const second = await api("/api/v1/storage/confirm", { body: { uploadId, actualBytes: 1200 } });
    expect(second.status).toBe(200);
    expect(second.body.data.alreadyConfirmed).toBe(true);

    const row = await testEnv.DB.prepare("SELECT storage_used_bytes, class_a_used FROM storage_buckets WHERE id = ?").bind(bucket.id).first<{ storage_used_bytes: number; class_a_used: number }>();
    expect(row).toEqual({ storage_used_bytes: 1200, class_a_used: 1 }); // actualBytes, not sizeBytes; counted once
    const intent = await testEnv.DB.prepare("SELECT status, actual_bytes, confirmed_at FROM upload_intents WHERE id = ?").bind(uploadId).first<{ status: string; actual_bytes: number; confirmed_at: string | null }>();
    expect(intent).toMatchObject({ status: "confirmed", actual_bytes: 1200 });
    expect(intent?.confirmed_at).toBeTruthy();
    expect((await count("usage_events"))).toBe(1);
    expect(await auditActions()).toContain("storage.confirm");
  });

  it("summarises the pool across buckets", async () => {
    await seedTwoBuckets();
    const rows = await testEnv.DB.prepare("SELECT id FROM storage_buckets ORDER BY priority").all<{ id: string }>();
    await testEnv.DB.prepare("UPDATE storage_buckets SET storage_used_bytes = ?, class_a_used = 5 WHERE id = ?").bind(2 * GB, rows.results![0]!.id).run();
    await testEnv.DB.prepare("UPDATE storage_buckets SET storage_used_bytes = ?, class_a_used = 7 WHERE id = ?").bind(1 * GB, rows.results![1]!.id).run();

    const summary = await api("/api/storage/summary");
    expect(summary.body.data.pool).toMatchObject({ storageUsedBytes: 3 * GB, storageLimitBytes: 20 * GB, classAUsed: 12, enabledBuckets: 2, totalBuckets: 2 });
    expect(summary.body.data.buckets.map((b: any) => b.priority)).toEqual([1, 2]);
  });
});
