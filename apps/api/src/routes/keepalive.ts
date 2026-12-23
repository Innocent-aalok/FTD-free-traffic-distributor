import { KeepaliveInputSchema, KeepaliveUpdateInputSchema, type KeepaliveTargetView } from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { HttpError, requireAdmin } from "../lib/auth.js";
import { nowIso, parseOrThrow, reqParam } from "../lib/util.js";
import { audit } from "../services/dns-switcher.js";
import { createKeepalive, keepaliveView, loadKeepalive, pingTarget } from "../services/keepalive.js";

/** Supabase keep-alive routes: register projects, see ping state, ping on demand. */
const keepalive = new Hono<{ Bindings: Env }>();

const COLUMNS =
  "id, label, url, anon_key_cipher, ping_path, ping_interval_hours, status, last_ping_at, last_attempt_at, last_latency_ms, last_error, enabled, created_at, updated_at";

/** GET /api/keepalive */
keepalive.get("/", requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare(`SELECT ${COLUMNS} FROM keepalive_targets ORDER BY created_at ASC`).all<{
    id: string;
    label: string;
    url: string;
    anon_key_cipher: string | null;
    ping_path: string | null;
    ping_interval_hours: number;
    status: string;
    last_ping_at: string | null;
    last_attempt_at: string | null;
    last_latency_ms: number | null;
    last_error: string | null;
    enabled: number;
    created_at: string;
    updated_at: string;
  }>();
  const targets: KeepaliveTargetView[] = (rows.results ?? []).map(keepaliveView);
  return c.json({ ok: true, data: { targets } });
});

/** POST /api/keepalive - register a project; the anon key is sealed before storage. */
keepalive.post("/", requireAdmin, async (c) => {
  const input = parseOrThrow(KeepaliveInputSchema, await c.req.json().catch(() => null));
  const target = await createKeepalive(c.env, input);
  return c.json({ ok: true, data: target }, 201);
});

/** PATCH /api/keepalive/:id - label, ping path, interval, enabled. */
keepalive.patch("/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  if (!(await loadKeepalive(c.env, id))) throw new HttpError(404, "keep-alive target not found", "NOT_FOUND");
  const input = parseOrThrow(KeepaliveUpdateInputSchema, await c.req.json().catch(() => null));
  const columns: Record<string, string> = {
    label: "label",
    pingPath: "ping_path",
    pingIntervalHours: "ping_interval_hours",
    enabled: "enabled",
  };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    const value = input[key as keyof typeof input];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  if (!sets.length) throw new HttpError(400, "no recognised fields to update", "BAD_REQUEST");
  sets.push("updated_at = ?");
  values.push(nowIso(), id);
  await c.env.DB.prepare(`UPDATE keepalive_targets SET ${sets.join(", ")} WHERE id = ?`).bind(...values).run();
  return c.json({ ok: true, data: keepaliveView((await loadKeepalive(c.env, id))!) });
});

/** POST /api/keepalive/:id/ping - send a ping right now, regardless of the interval. */
keepalive.post("/:id/ping", requireAdmin, async (c) => {
  const row = await loadKeepalive(c.env, reqParam(c, "id"));
  if (!row) throw new HttpError(404, "keep-alive target not found", "NOT_FOUND");
  const outcome = await pingTarget(c.env, row);
  return c.json({ ok: true, data: { target: keepaliveView((await loadKeepalive(c.env, row.id))!), outcome } });
});

/** DELETE /api/keepalive/:id */
keepalive.delete("/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  const row = await loadKeepalive(c.env, id);
  if (!row) throw new HttpError(404, "keep-alive target not found", "NOT_FOUND");
  await c.env.DB.prepare("DELETE FROM keepalive_targets WHERE id = ?").bind(id).run();
  await audit(c.env, "keepalive.delete", `${row.label} (${row.url}) removed`);
  return c.json({ ok: true, data: { id, deleted: true } });
});

export default keepalive;
