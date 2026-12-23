import { AwsClient } from "aws4fetch";
import type {
  ConfirmUploadInput,
  ConfirmUploadResult,
  CreateStorageBucketInput,
  PresignInput,
  PresignResult,
  StorageBucketView,
  StorageProviderId,
  StorageSummary,
  UpdateStorageBucketInput,
} from "@ftd/shared";
import { getProviderSpec } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { HttpError } from "../lib/auth.js";
import { BadRequestError, newId, nowIso } from "../lib/util.js";
import { openConnection } from "./connections.js";

/**
 * Multi-bucket storage router.
 *
 * Strictly enforces the Zero Proxy Loop: the control plane never touches file
 * bytes. It only selects a bucket with free-tier headroom, presigns a short-lived
 * direct upload, and tracks usage locally once the SDK confirms the upload.
 *
 * Routing rule: the highest-priority (lowest `priority`) enabled bucket wins
 * while every tracked usage counter stays below `thresholdPercent` (default 85)
 * of its monthly limit and the new file still fits. When the primary crosses the
 * threshold, the router silently switches to the next bucket.
 */

/** Presigned S3 uploads are usable for 10 minutes. */
export const PRESIGN_EXPIRES_SECONDS = 600;
/** Supabase signed upload URLs live 2 hours (provider-fixed). */
export const SUPABASE_SIGN_EXPIRES_SECONDS = 7200;

export type StorageBucketRow = {
  id: string;
  connection_id: string;
  provider_id: string;
  label: string | null;
  priority: number;
  public_base_url: string | null;
  storage_limit_bytes: number | null;
  egress_limit_bytes: number | null;
  class_a_limit: number | null;
  class_b_limit: number | null;
  storage_used_bytes: number;
  egress_used_bytes: number;
  class_a_used: number;
  class_b_used: number;
  threshold_percent: number;
  s3_region: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
};

const BUCKET_COLUMNS =
  "id, connection_id, provider_id, label, priority, public_base_url, storage_limit_bytes, egress_limit_bytes, class_a_limit, class_b_limit, storage_used_bytes, egress_used_bytes, class_a_used, class_b_used, threshold_percent, s3_region, enabled, created_at, updated_at";

export const STORAGE_PROVIDER_IDS: readonly StorageProviderId[] = [
  "cloudflare_r2",
  "backblaze_b2",
  "cloudinary",
  "supabase_storage",
];

export function bucketView(row: StorageBucketRow): StorageBucketView {
  return {
    id: row.id,
    connectionId: row.connection_id,
    providerId: row.provider_id as StorageProviderId,
    label: row.label,
    priority: row.priority,
    publicBaseUrl: row.public_base_url,
    storageLimitBytes: row.storage_limit_bytes,
    egressLimitBytes: row.egress_limit_bytes,
    classALimit: row.class_a_limit,
    classBLimit: row.class_b_limit,
    storageUsedBytes: row.storage_used_bytes,
    egressUsedBytes: row.egress_used_bytes,
    classAUsed: row.class_a_used,
    classBUsed: row.class_b_used,
    thresholdPercent: row.threshold_percent,
    s3Region: row.s3_region,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** percent used against the limit; null limit = unlimited (never over) */
function usagePct(used: number, limit: number | null): number {
  if (limit === null || limit <= 0) return 0;
  return Math.round((used / limit) * 100);
}

export function bucketUsagePct(row: StorageBucketRow): number {
  return usagePct(row.storage_used_bytes, row.storage_limit_bytes);
}

function overThreshold(used: number, limit: number | null, threshold: number): boolean {
  if (limit === null || limit <= 0) return false;
  return used / limit >= threshold / 100;
}

/**
 * Picks the bucket for a new upload: first (by priority) enabled bucket that is
 * under the threshold on storage, egress and Class A writes, and where the file
 * still fits under the storage limit. A null limit counts as unlimited.
 */
export function selectBucket(rows: StorageBucketRow[], sizeBytes: number): StorageBucketRow | null {
  const candidates = [...rows]
    .filter((r) => r.enabled === 1)
    .sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
  for (const row of candidates) {
    if (overThreshold(row.storage_used_bytes, row.storage_limit_bytes, row.threshold_percent)) continue;
    if (overThreshold(row.egress_used_bytes, row.egress_limit_bytes, row.threshold_percent)) continue;
    if (overThreshold(row.class_a_used, row.class_a_limit, row.threshold_percent)) continue;
    if (row.storage_limit_bytes !== null && row.storage_used_bytes + sizeBytes > row.storage_limit_bytes) continue;
    if (row.class_a_limit !== null && row.class_a_used + 1 > row.class_a_limit) continue;
    return row;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Provider-specific direct-upload instructions
// ---------------------------------------------------------------------------

/**
 * S3 SigV4 presigned PUT (query-string signing) - used for Cloudflare R2
 * (`https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`) and Backblaze
 * B2 (`https://s3.<region>.backblazeb2.com/<bucket>/<key>`).
 * `X-Amz-Expires` caps the URL lifetime; aws4fetch signs it via Web Crypto.
 */
export async function s3PresignedPut(
  endpointUrl: string,
  accessKeyId: string,
  secretAccessKey: string,
  region: string,
): Promise<string> {
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region });
  const request = new Request(`${endpointUrl}${endpointUrl.includes("?") ? "&" : "?"}X-Amz-Expires=${PRESIGN_EXPIRES_SECONDS}`, {
    method: "PUT",
  });
  const signed = await client.sign(request, { aws: { signQuery: true } });
  return signed.url;
}

async function sha1Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cloudinary signed-upload signature: SHA-1 over the alphabetically sorted
 * `key=value` pairs joined with `&` (excluding file/api_key/resource_type/
 * cloud_name) with the api_secret appended - per Cloudinary's authentication
 * signatures reference. Returns the form fields to POST alongside the file.
 */
export async function cloudinarySignedFields(
  params: Record<string, string>,
  apiKey: string,
  apiSecret: string,
): Promise<Record<string, string>> {
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join("&");
  const signature = await sha1Hex(`${toSign}${apiSecret}`);
  return { ...params, api_key: apiKey, signature };
}

/**
 * Supabase Storage signed upload: POST /storage/v1/object/upload/sign/{bucket}/{path}
 * with the service-role key returns `{ url, token }`; the file is then PUT to
 * /storage/v1/object/upload/sign/{bucket}/{path}?token=<jwt> without further auth.
 */
export async function supabaseSignedUpload(
  projectUrl: string,
  serviceRoleKey: string,
  bucket: string,
  objectKey: string,
): Promise<{ uploadUrl: string; token: string | null }> {
  const base = projectUrl.replace(/\/$/, "");
  const signPath = `/storage/v1/object/upload/sign/${bucket}/${objectKey}`;
  const res = await fetch(`${base}${signPath}`, {
    method: "POST",
    headers: { authorization: `Bearer ${serviceRoleKey}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new HttpError(502, `Supabase Storage sign request failed with HTTP ${res.status}`, "SUPABASE_SIGN_FAILED");
  }
  const data = (await res.json()) as { url?: string; token?: string };
  const token = data.token ?? null;
  if (data.url) {
    return { uploadUrl: `${base}${data.url}`, token };
  }
  if (!token) {
    throw new HttpError(502, "Supabase Storage sign response contained no upload url or token", "SUPABASE_SIGN_FAILED");
  }
  return { uploadUrl: `${base}${signPath}?token=${encodeURIComponent(token)}`, token };
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 120);
}

/** Keeps user paths inside the bucket: no traversal, no separators, no empties. */
export function sanitizeFilename(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const cleaned = sanitizeSegment(base);
  return cleaned || "file";
}

function requireCredential(credentials: Record<string, string>, name: string, bucketId: string): string {
  const value = credentials[name];
  if (!value) {
    throw new HttpError(
      400,
      `the linked provider connection is missing the "${name}" credential (bucket ${bucketId})`,
      "MISSING_CREDENTIAL",
    );
  }
  return value;
}

/** Builds the direct-upload instructions for one bucket + one file. */
export async function buildUploadInstructions(
  bucket: StorageBucketRow,
  credentials: Record<string, string>,
  objectKey: string,
  contentType: string,
): Promise<PresignResult["upload"]> {
  switch (bucket.provider_id) {
    case "cloudflare_r2": {
      const accountId = requireCredential(credentials, "account_id", bucket.id);
      const accessKeyId = requireCredential(credentials, "access_key_id", bucket.id);
      const secretAccessKey = requireCredential(credentials, "secret_access_key", bucket.id);
      const bucketName = requireCredential(credentials, "bucket", bucket.id);
      const url = await s3PresignedPut(
        `https://${accountId}.r2.cloudflarestorage.com/${bucketName}/${objectKey}`,
        accessKeyId,
        secretAccessKey,
        "auto",
      );
      return { url, method: "PUT" };
    }
    case "backblaze_b2": {
      const keyId = requireCredential(credentials, "key_id", bucket.id);
      const applicationKey = requireCredential(credentials, "application_key", bucket.id);
      const bucketName = requireCredential(credentials, "bucket", bucket.id);
      const region = bucket.s3_region || "us-west-004";
      const url = await s3PresignedPut(
        `https://s3.${region}.backblazeb2.com/${bucketName}/${objectKey}`,
        keyId,
        applicationKey,
        region,
      );
      return { url, method: "PUT" };
    }
    case "cloudinary": {
      const cloudName = requireCredential(credentials, "cloud_name", bucket.id);
      const apiKey = requireCredential(credentials, "api_key", bucket.id);
      const apiSecret = requireCredential(credentials, "api_secret", bucket.id);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      // public_id makes the delivered asset id deterministic, so the stored
      // publicUrl matches what Cloudinary serves after the upload
      const formFields = await cloudinarySignedFields({ public_id: objectKey, timestamp }, apiKey, apiSecret);
      return {
        url: `https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`,
        method: "POST",
        formFields,
      };
    }
    case "supabase_storage": {
      const projectUrl = requireCredential(credentials, "url", bucket.id);
      const serviceRoleKey = requireCredential(credentials, "service_role_key", bucket.id);
      const bucketName = requireCredential(credentials, "bucket", bucket.id);
      const { uploadUrl } = await supabaseSignedUpload(projectUrl, serviceRoleKey, bucketName, objectKey);
      return {
        url: uploadUrl,
        method: "PUT",
        headers: { "x-upsert": "true", "cache-control": "3600", "content-type": contentType },
      };
    }
    default:
      throw new HttpError(400, `unsupported storage provider: ${bucket.provider_id}`, "UNSUPPORTED_PROVIDER");
  }
}

// ---------------------------------------------------------------------------
// Engine entry points used by the routes
// ---------------------------------------------------------------------------

async function fetchBuckets(env: Env): Promise<StorageBucketRow[]> {
  const rows = await env.DB.prepare(`SELECT ${BUCKET_COLUMNS} FROM storage_buckets`).all<StorageBucketRow>();
  return rows.results ?? [];
}

export async function getBucketRow(env: Env, id: string): Promise<StorageBucketRow> {
  const row = await env.DB.prepare(`SELECT ${BUCKET_COLUMNS} FROM storage_buckets WHERE id = ?`)
    .bind(id)
    .first<StorageBucketRow>();
  if (!row) throw new HttpError(404, "storage bucket not found", "BUCKET_NOT_FOUND");
  return row;
}

export async function createBucket(env: Env, input: CreateStorageBucketInput): Promise<StorageBucketRow> {
  const conn = await env.DB
    .prepare("SELECT id, provider_id FROM provider_connections WHERE id = ?")
    .bind(input.connectionId)
    .first<{ id: string; provider_id: string }>();
  if (!conn) throw new HttpError(404, "provider connection not found", "CONNECTION_NOT_FOUND");
  if (!STORAGE_PROVIDER_IDS.includes(conn.provider_id as StorageProviderId)) {
    throw new BadRequestError(`provider ${conn.provider_id} is not a storage provider`);
  }
  const id = newId();
  const now = nowIso();
  await env.DB
    .prepare(
      `INSERT INTO storage_buckets (id, connection_id, provider_id, label, priority, public_base_url, storage_limit_bytes, egress_limit_bytes, class_a_limit, class_b_limit, storage_used_bytes, egress_used_bytes, class_a_used, class_b_used, threshold_percent, s3_region, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.connectionId,
      conn.provider_id,
      input.label ?? null,
      input.priority,
      input.publicBaseUrl ?? null,
      input.storageLimitBytes ?? null,
      input.egressLimitBytes ?? null,
      input.classALimit ?? null,
      input.classBLimit ?? null,
      input.thresholdPercent,
      input.s3Region ?? null,
      input.enabled ? 1 : 0,
      now,
      now,
    )
    .run();
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("storage.bucket.create", `${conn.provider_id} bucket added (priority ${input.priority}, threshold ${input.thresholdPercent}%)`, now)
    .run();
  return getBucketRow(env, id);
}

export async function updateBucket(env: Env, id: string, input: UpdateStorageBucketInput): Promise<StorageBucketRow> {
  const row = await getBucketRow(env, id);
  const next = {
    label: input.label ?? row.label,
    priority: input.priority ?? row.priority,
    publicBaseUrl: input.publicBaseUrl === undefined ? row.public_base_url : input.publicBaseUrl,
    storageLimitBytes: input.storageLimitBytes === undefined ? row.storage_limit_bytes : input.storageLimitBytes,
    egressLimitBytes: input.egressLimitBytes === undefined ? row.egress_limit_bytes : input.egressLimitBytes,
    classALimit: input.classALimit === undefined ? row.class_a_limit : input.classALimit,
    classBLimit: input.classBLimit === undefined ? row.class_b_limit : input.classBLimit,
    thresholdPercent: input.thresholdPercent ?? row.threshold_percent,
    s3Region: input.s3Region === undefined ? row.s3_region : input.s3Region,
    enabled: input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
  };
  await env.DB
    .prepare(
      `UPDATE storage_buckets SET label = ?, priority = ?, public_base_url = ?, storage_limit_bytes = ?, egress_limit_bytes = ?,
       class_a_limit = ?, class_b_limit = ?, threshold_percent = ?, s3_region = ?, enabled = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(
      next.label,
      next.priority,
      next.publicBaseUrl,
      next.storageLimitBytes,
      next.egressLimitBytes,
      next.classALimit,
      next.classBLimit,
      next.thresholdPercent,
      next.s3Region,
      next.enabled,
      nowIso(),
      id,
    )
    .run();
  return getBucketRow(env, id);
}

export async function deleteBucket(env: Env, id: string): Promise<void> {
  const row = await getBucketRow(env, id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM storage_buckets WHERE id = ?").bind(id),
    env.DB.prepare("DELETE FROM upload_intents WHERE bucket_id = ?").bind(id),
  ]);
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("storage.bucket.delete", `${row.provider_id} bucket removed with its upload intents`, nowIso())
    .run();
}

export async function storageSummary(env: Env): Promise<StorageSummary> {
  const rows = await fetchBuckets(env);
  const enabled = rows.filter((r) => r.enabled === 1);
  const sum = (pick: (r: StorageBucketRow) => number) => enabled.reduce((acc, r) => acc + pick(r), 0);
  const limitsAreSet = (pick: (r: StorageBucketRow) => number | null) => enabled.some((r) => pick(r) !== null);
  return {
    pool: {
      storageUsedBytes: sum((r) => r.storage_used_bytes),
      storageLimitBytes: limitsAreSet((r) => r.storage_limit_bytes)
        ? sum((r) => r.storage_limit_bytes ?? 0)
        : null,
      egressUsedBytes: sum((r) => r.egress_used_bytes),
      egressLimitBytes: limitsAreSet((r) => r.egress_limit_bytes) ? sum((r) => r.egress_limit_bytes ?? 0) : null,
      classAUsed: sum((r) => r.class_a_used),
      classALimit: limitsAreSet((r) => r.class_a_limit) ? sum((r) => r.class_a_limit ?? 0) : null,
      classBUsed: sum((r) => r.class_b_used),
      classBLimit: limitsAreSet((r) => r.class_b_limit) ? sum((r) => r.class_b_limit ?? 0) : null,
      enabledBuckets: enabled.length,
      totalBuckets: rows.length,
    },
    buckets: rows
      .slice()
      .sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at))
      .map(bucketView),
  };
}

/** Presigns a direct upload and records the pending intent. Bytes never flow through FTD. */
export async function presignUpload(env: Env, input: PresignInput): Promise<PresignResult> {
  const buckets = await fetchBuckets(env);
  const bucket = selectBucket(buckets, input.sizeBytes);
  if (!bucket) {
    throw new HttpError(
      503,
      "no enabled storage bucket has enough headroom for this upload (size or threshold reached)",
      "NO_BUCKET_HEADROOM",
    );
  }
  const connection = await openConnection(env, bucket.connection_id);
  const uploadId = newId();
  const objectKey = `${sanitizeSegment(input.folder ?? "").replace(/_+$/, "")}${input.folder ? "/" : ""}${uploadId.slice(0, 8)}-${sanitizeFilename(input.filename)}`;
  const publicBaseUrl = (bucket.public_base_url ?? "").replace(/\/$/, "");
  const publicUrl = publicBaseUrl ? `${publicBaseUrl}/${objectKey}` : objectKey;
  const upload = await buildUploadInstructions(bucket, connection.credentials, objectKey, input.contentType);

  const now = nowIso();
  await env.DB
    .prepare(
      "INSERT INTO upload_intents (id, bucket_id, object_key, content_type, size_bytes, actual_bytes, public_url, status, created_at, confirmed_at) VALUES (?, ?, ?, ?, ?, NULL, ?, 'pending', ?, NULL)",
    )
    .bind(uploadId, bucket.id, objectKey, input.contentType, input.sizeBytes, publicUrl, now)
    .run();
  return {
    uploadId,
    bucketId: bucket.id,
    provider: bucket.provider_id as StorageProviderId,
    objectKey,
    upload,
    publicUrl,
    expiresInSec: bucket.provider_id === "supabase_storage" ? SUPABASE_SIGN_EXPIRES_SECONDS : PRESIGN_EXPIRES_SECONDS,
  };
}

/**
 * Confirms an upload and moves the usage counters exactly once: the intent row
 * flips pending -> confirmed in a conditional UPDATE, so confirming twice (or a
 * retried request) never double-counts storage or Class A writes.
 */
export async function confirmUpload(env: Env, input: ConfirmUploadInput): Promise<ConfirmUploadResult> {
  const intent = await env.DB
    .prepare("SELECT id, bucket_id, object_key, size_bytes, actual_bytes, public_url, status FROM upload_intents WHERE id = ?")
    .bind(input.uploadId)
    .first<{ id: string; bucket_id: string; object_key: string; size_bytes: number; actual_bytes: number | null; public_url: string; status: string }>();
  if (!intent) throw new HttpError(404, "upload intent not found (wrong uploadId or it was deleted with its bucket)", "INTENT_NOT_FOUND");

  if (intent.status === "confirmed") {
    return { uploadId: intent.id, status: "confirmed", publicUrl: intent.public_url, alreadyConfirmed: true };
  }
  const bucket = await getBucketRow(env, intent.bucket_id);
  const actualBytes = input.actualBytes ?? intent.actual_bytes ?? intent.size_bytes;

  const flip = await env.DB
    .prepare("UPDATE upload_intents SET status = 'confirmed', actual_bytes = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'")
    .bind(actualBytes, nowIso(), intent.id)
    .run();
  if ((flip.meta?.changes ?? 0) === 0) {
    // a concurrent confirm won the race; report idempotent success
    return { uploadId: intent.id, status: "confirmed", publicUrl: intent.public_url, alreadyConfirmed: true };
  }

  await env.DB
    .prepare(
      "UPDATE storage_buckets SET storage_used_bytes = storage_used_bytes + ?, class_a_used = class_a_used + 1, updated_at = ? WHERE id = ?",
    )
    .bind(actualBytes, nowIso(), bucket.id)
    .run();

  const now = nowIso();
  await env.DB
    .prepare("INSERT INTO usage_events (provider_id, metric, observed_pct, quota_pct, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(bucket.provider_id, "storage_used_pct", bucketUsagePct({ ...bucket, storage_used_bytes: bucket.storage_used_bytes + actualBytes }), 100, now)
    .run();
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("storage.confirm", `${intent.object_key} confirmed (${actualBytes} bytes, +1 Class A op)`, now)
    .run();

  return { uploadId: intent.id, status: "confirmed", publicUrl: intent.public_url, alreadyConfirmed: false };
}
