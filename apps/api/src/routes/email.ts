import {
  CreateEmailProviderInputSchema,
  SendEmailInputSchema,
  UpdateEmailProviderInputSchema,
} from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { requireAdmin } from "../lib/auth.js";
import { parseOrThrow, reqParam } from "../lib/util.js";
import {
  createEmailProvider,
  deleteEmailProvider,
  emailPoolSummary,
  emailProviderView,
  getEmailProviderRow,
  sendWithFailover,
  updateEmailProvider,
} from "../services/email-router.js";
import { requireScope, requireV1Auth, type V1Env } from "./v1-auth.js";

/**
 * Email fallback pool routes.
 *
 * Admin side (X-Admin-Key): provider pool CRUD.
 * Runtime side (/api/v1, App key with email:send or Admin key): send with
 * automatic failover across the pool.
 */
const email = new Hono<{ Bindings: Env }>();

/** GET /api/email/providers - the ordered pool with today's usage. */
email.get("/providers", requireAdmin, async (c) => {
  return c.json({ ok: true, data: await emailPoolSummary(c.env) });
});

/** POST /api/email/providers - link an email connection into the pool. */
email.post("/providers", requireAdmin, async (c) => {
  const input = parseOrThrow(CreateEmailProviderInputSchema, await c.req.json().catch(() => null));
  const row = await createEmailProvider(c.env, input);
  return c.json({ ok: true, data: emailProviderView(row) }, 201);
});

/** PATCH /api/email/providers/:id - priority / daily limit / enabled. */
email.patch("/providers/:id", requireAdmin, async (c) => {
  const input = parseOrThrow(UpdateEmailProviderInputSchema, await c.req.json().catch(() => null));
  const row = await updateEmailProvider(c.env, reqParam(c, "id"), input);
  return c.json({ ok: true, data: emailProviderView(row) });
});

/** DELETE /api/email/providers/:id - remove one provider from the pool. */
email.delete("/providers/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  await getEmailProviderRow(c.env, id); // 404 for unknown ids
  await deleteEmailProvider(c.env, id);
  return c.json({ ok: true, data: { id, deleted: true } });
});

export default email;

/**
 * Runtime sub-router mounted at /api/v1/email: send with failover.
 * Auth: Admin key or an App key with the email:send scope.
 */
export const emailRuntime = new Hono<V1Env>();

emailRuntime.use("*", requireV1Auth, requireScope("email:send"));

emailRuntime.post("/send", async (c) => {
  const input = parseOrThrow(SendEmailInputSchema, await c.req.json().catch(() => null));
  return c.json({ ok: true, data: await sendWithFailover(c.env, input) }, 202);
});
