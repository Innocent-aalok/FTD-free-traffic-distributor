import {
  ShieldApplyInputSchema,
  type ShieldRuleResult,
  type ShieldRuleSelection,
  type ShieldStatus,
  type ShieldZoneView,
} from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { HttpError, requireAdmin } from "../lib/auth.js";
import { BadRequestError, newId, nowIso, parseOrThrow } from "../lib/util.js";
import { describeCloudflareError, listZones } from "../services/cloudflare.js";
import { openCloudflareConnection } from "../services/connections.js";
import { applyShield, readShieldStatus } from "../services/shield.js";

/**
 * Auto-Shield routes. All four protections are applied with the stored
 * Cloudflare token; `dryRun` returns the exact Cloudflare requests first.
 */
const shield = new Hono<{ Bindings: Env }>();

type ShieldZoneRow = {
  id: string;
  connection_id: string;
  zone_id: string;
  zone_name: string | null;
  rules: string;
  rate_limit_path_prefix: string;
  rate_limit_requests_per_period: number;
  cache_path_prefix: string;
  cache_ttl_seconds: number;
  last_results: string | null;
  last_applied_at: string | null;
  updated_at: string;
};

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function zoneView(row: ShieldZoneRow): ShieldZoneView {
  return {
    id: row.id,
    connectionId: row.connection_id,
    zoneId: row.zone_id,
    zoneName: row.zone_name,
    rules: parseJson<ShieldRuleSelection>(row.rules, { botFight: true, hotlink: true, rateLimit: true, edgeCache: true }),
    rateLimitPathPrefix: row.rate_limit_path_prefix,
    rateLimitRequestsPerPeriod: row.rate_limit_requests_per_period,
    cachePathPrefix: row.cache_path_prefix,
    cacheTtlSeconds: row.cache_ttl_seconds,
    lastResults: parseJson<ShieldRuleResult[]>(row.last_results, []),
    lastAppliedAt: row.last_applied_at,
    updatedAt: row.updated_at,
  };
}

/** GET /api/shield - zones Auto-Shield has been applied to, with the last per-rule results. */
shield.get("/", requireAdmin, async (c) => {
  const rows = await c.env.DB
    .prepare(
      "SELECT id, connection_id, zone_id, zone_name, rules, rate_limit_path_prefix, rate_limit_requests_per_period, cache_path_prefix, cache_ttl_seconds, last_results, last_applied_at, updated_at FROM shield_zones ORDER BY updated_at DESC",
    )
    .all<ShieldZoneRow>();
  return c.json({ ok: true, data: { zones: (rows.results ?? []).map(zoneView) } });
});

/** GET /api/shield/zones?connectionId= - zones the stored token can see (dashboard picker). */
shield.get("/zones", requireAdmin, async (c) => {
  const connectionId = c.req.query("connectionId");
  if (!connectionId) throw new BadRequestError("connectionId query parameter is required");
  try {
    const zones = await listZones(await openCloudflareConnection(c.env, connectionId));
    return c.json({ ok: true, data: { zones: zones.map((z) => ({ id: z.id, name: z.name, status: z.status })) } });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, describeCloudflareError(err, "Zone Read"), "CLOUDFLARE_ERROR");
  }
});

/**
 * DELETE /api/shield/zones/:zoneId - untrack one zone.
 *
 * Removes only the stored Auto-Shield configuration row(s) for the zone; the
 * protections themselves stay active on Cloudflare until the user deletes the
 * FTD rules there (they are plain Cloudflare rules). `connectionId` can be
 * given as a query parameter when the same zone is tracked under several
 * connections - without it every stored row for the zone is removed.
 */
shield.delete("/zones/:zoneId", requireAdmin, async (c) => {
  const zoneId = c.req.param("zoneId");
  const connectionId = c.req.query("connectionId");
  const rows = await c.env.DB
    .prepare(
      `SELECT id, connection_id, zone_name FROM shield_zones WHERE zone_id = ?${connectionId ? " AND connection_id = ?" : ""}`,
    )
    .bind(...(connectionId ? [zoneId, connectionId] : [zoneId]))
    .all<{ id: string; connection_id: string; zone_name: string | null }>();
  const targets = rows.results ?? [];
  if (targets.length === 0) {
    throw new HttpError(404, "no Auto-Shield configuration stored for this zone", "NOT_FOUND");
  }
  for (const row of targets) {
    await c.env.DB.prepare("DELETE FROM shield_zones WHERE id = ?").bind(row.id).run();
    await c.env.DB
      .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
      .bind(
        "shield.untrack",
        `${row.zone_name ?? zoneId} untracked (Cloudflare rules stay active until removed in the zone)`,
        nowIso(),
      )
      .run();
  }
  return c.json({
    ok: true,
    data: { zoneId, untracked: targets.length, note: "The Cloudflare protections stay active; delete the FTD rules in the zone to remove them." },
  });
});

/**
 * POST /api/shield/apply - apply the selected protections (or preview them with dryRun).
 * Every rule outcome of a real apply is written to the audit log.
 */
shield.post("/apply", requireAdmin, async (c) => {
  const input = parseOrThrow(ShieldApplyInputSchema, await c.req.json().catch(() => null));
  const auth = await openCloudflareConnection(c.env, input.connectionId);
  const result = await applyShield(auth, input);
  if (!input.dryRun) {
    const now = nowIso();
    // one row per (connection, zone): a re-apply updates the stored settings and results
    await c.env.DB
      .prepare(
        "INSERT INTO shield_zones (id, connection_id, zone_id, zone_name, rules, rate_limit_path_prefix, rate_limit_requests_per_period, cache_path_prefix, cache_ttl_seconds, last_results, last_applied_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(connection_id, zone_id) DO UPDATE SET zone_name = excluded.zone_name, rules = excluded.rules, rate_limit_path_prefix = excluded.rate_limit_path_prefix, rate_limit_requests_per_period = excluded.rate_limit_requests_per_period, cache_path_prefix = excluded.cache_path_prefix, cache_ttl_seconds = excluded.cache_ttl_seconds, last_results = excluded.last_results, last_applied_at = excluded.last_applied_at, updated_at = excluded.updated_at",
      )
      .bind(
        newId(),
        input.connectionId,
        input.zoneId,
        result.zoneName,
        JSON.stringify(input.rules),
        input.rateLimitPathPrefix,
        input.rateLimitRequestsPerPeriod,
        input.cachePathPrefix,
        input.cacheTtlSeconds,
        JSON.stringify(result.results),
        now,
        now,
        now,
      )
      .run();
    for (const rule of result.results) {
      if (rule.status !== "applied" && rule.status !== "error") continue;
      await c.env.DB
        .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
        .bind(`shield.rule.${rule.rule}`, `${result.zoneName ?? input.zoneId}: ${rule.label} - ${rule.status}: ${rule.detail}`, now)
        .run();
    }
    await c.env.DB
      .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
      .bind(
        "shield.apply",
        `${result.zoneName ?? input.zoneId}: ${result.results.filter((r) => r.status === "applied").length} applied, ${result.results.filter((r) => r.status === "already_active").length} already active, ${result.results.filter((r) => r.status === "error").length} failed`,
        now,
      )
      .run();
  }
  return c.json({ ok: true, data: result });
});

/** GET /api/shield/status?connectionId=&zoneId= - live state of the four protections. */
shield.get("/status", requireAdmin, async (c) => {
  const connectionId = c.req.query("connectionId");
  const zoneId = c.req.query("zoneId");
  if (!connectionId || !zoneId) throw new BadRequestError("connectionId and zoneId query parameters are required");
  const auth = await openCloudflareConnection(c.env, connectionId);
  const live = await readShieldStatus(auth, zoneId);
  const stored = await c.env.DB
    .prepare(
      "SELECT rules, rate_limit_path_prefix, rate_limit_requests_per_period, cache_path_prefix, cache_ttl_seconds, last_results, last_applied_at FROM shield_zones WHERE connection_id = ? AND zone_id = ?",
    )
    .bind(connectionId, zoneId)
    .first<Omit<ShieldZoneRow, "id" | "connection_id" | "zone_id" | "zone_name" | "updated_at">>();
  const status: ShieldStatus = {
    zoneId,
    zoneName: live.zoneName,
    rules: live.rules,
    configured: stored
      ? {
          rules: parseJson<ShieldRuleSelection>(stored.rules, { botFight: true, hotlink: true, rateLimit: true, edgeCache: true }),
          rateLimitPathPrefix: stored.rate_limit_path_prefix,
          rateLimitRequestsPerPeriod: stored.rate_limit_requests_per_period,
          cachePathPrefix: stored.cache_path_prefix,
          cacheTtlSeconds: stored.cache_ttl_seconds,
        }
      : null,
    lastAppliedAt: stored?.last_applied_at ?? null,
    lastResults: parseJson<ShieldRuleResult[]>(stored?.last_results ?? null, []),
  };
  return c.json({ ok: true, data: status });
});

export default shield;
