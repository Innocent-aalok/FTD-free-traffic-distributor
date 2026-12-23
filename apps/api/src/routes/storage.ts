import {
  ConfirmUploadInputSchema,
  CreateStorageBucketInputSchema,
  PresignInputSchema,
  UpdateStorageBucketInputSchema,
} from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { requireAdmin } from "../lib/auth.js";
import { parseOrThrow, reqParam } from "../lib/util.js";
import {
  bucketView,
  confirmUpload,
  createBucket,
  deleteBucket,
  getBucketRow,
  presignUpload,
  storageSummary,
  updateBucket,
} from "../services/storage-router.js";
import { requireScope, requireV1Auth, type V1Env } from "./v1-auth.js";

/**
 * Storage pool routes.
 *
 * Admin side (X-Admin-Key): bucket registry CRUD + the combined pool summary.
 * Runtime side (/api/v1, App key or Admin key): presign + confirm - the SDK's
 * upload flow. File bytes never enter this Worker (Zero Proxy Loop).
 */
const storage = new Hono<{ Bindings: Env }>();

/** GET /api/storage/buckets - the ordered bucket registry. */
storage.get("/buckets", requireAdmin, async (c) => {
  const summary = await storageSummary(c.env);
  return c.json({ ok: true, data: { buckets: summary.buckets } });
});

/** POST /api/storage/buckets - link a storage provider connection into the pool. */
storage.post("/buckets", requireAdmin, async (c) => {
  const input = parseOrThrow(CreateStorageBucketInputSchema, await c.req.json().catch(() => null));
  const row = await createBucket(c.env, input);
  return c.json({ ok: true, data: bucketView(row) }, 201);
});

/** GET /api/storage/summary - combined pool usage + per-bucket breakdown. */
storage.get("/summary", requireAdmin, async (c) => {
  return c.json({ ok: true, data: await storageSummary(c.env) });
});

/** PATCH /api/storage/buckets/:id - limits, priority, threshold, enabled... */
storage.patch("/buckets/:id", requireAdmin, async (c) => {
  const input = parseOrThrow(UpdateStorageBucketInputSchema, await c.req.json().catch(() => null));
  const row = await updateBucket(c.env, reqParam(c, "id"), input);
  return c.json({ ok: true, data: bucketView(row) });
});

/** DELETE /api/storage/buckets/:id - unlink the bucket and forget its upload intents. */
storage.delete("/buckets/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  await getBucketRow(c.env, id); // 404 for unknown ids
  await deleteBucket(c.env, id);
  return c.json({ ok: true, data: { id, deleted: true } });
});

export default storage;

/**
 * Runtime sub-router mounted at /api/v1/storage: presign + confirm for @ftd/sdk.
 * Auth: Admin key (all scopes) or an App key with the storage:write scope.
 */
export const storageRuntime = new Hono<V1Env>();

storageRuntime.use("*", requireV1Auth, requireScope("storage:write"));storageRuntime.post("/presign", async (c) => {
  const input = parseOrThrow(PresignInputSchema, await c.req.json().catch(() => null));
  return c.json({ ok: true, data: await presignUpload(c.env, input) }, 201);
});

storageRuntime.post("/confirm", async (c) => {
  const input = parseOrThrow(ConfirmUploadInputSchema, await c.req.json().catch(() => null));
  return c.json({ ok: true, data: await confirmUpload(c.env, input) });
});
