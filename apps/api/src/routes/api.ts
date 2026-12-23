import type { Context } from "hono";
import { Hono } from "hono";
import type { StatusCode } from "hono/utils/http-status";
import {
  CreateProviderInputSchema,
  UpdateProviderInputSchema,
  getProviderSpec,
  providerCatalog,
  type OverviewStats,
  type ProviderConnectionView,
  type ProviderSpec,
} from "@ftd/shared";
import type { Env } from "../db/index.js";
import { HttpError, requireAdmin } from "../lib/auth.js";
import { openCredentials, sealCredentials } from "../lib/crypto.js";
import { BadRequestError, daysAgoIso, hoursAgoIso, newId, nowIso, parseOrThrow } from "../lib/util.js";
import appkeys from "./appkeys.js";
import email from "./email.js";
import failover from "./failover.js";
import keepalive from "./keepalive.js";
import scanner from "./scanner.js";
import shield from "./shield.js";
import storage from "./storage.js";
import v1 from "./v1.js";
import watchdog from "./watchdog.js";

/**
 * Core control-plane routes: health, login check, provider catalog,
 * encrypted provider CRUD (masked responses) and the dashboard overview.
 *
 * Zero Proxy Loop: nothing here serves visitor traffic. These endpoints only
 * configure routing; visitor traffic goes directly to the chosen provider.
 */
type ApiContext = Context<{ Bindings: Env }>;
const api = new Hono<{ Bindings: Env }>();

api.onError((err, c) => {
  if (err instanceof HttpError || err instanceof BadRequestError) {
    const status = (err instanceof HttpError ? err.status : 400) as StatusCode;
    const code = err instanceof HttpError ? err.code : err.code;
    const body = { ok: false as const, error: err.message, code };
    return c.newResponse(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }
  console.error("unhandled error:", err);
  return c.json({ ok: false, error: "Internal server error", code: "INTERNAL" }, 500);
});

/** View of a stored row: catalog metadata plus masks; no secrets ever leave the API. */
function connectionView(
  raw: Record<string, unknown>,
  spec: ProviderSpec,
): ProviderConnectionView {
  const status = String(raw.status ?? "connected");
  return {
    id: String(raw.id),
    providerId: String(raw.provider_id),
    label: raw.label ? String(raw.label) : spec.label,
    category: spec.category,
    tier: spec.tier,
    freeTierSummary: spec.freeTierSummary,
    warning: spec.warning ?? null,
    enabled: raw.enabled === 1,
    status:
      status === "connected" || status === "error" || status === "paused" ? status : "connected",
    lastCheckedAt: raw.last_checked_at ? String(raw.last_checked_at) : null,
    createdAt: String(raw.created_at),
    maskedCredentials: spec.fields.map((f) => ({
      name: f.name,
      label: f.label,
      maskedValue: "****",
    })),
  };
}

/** GET /api/health - liveness, no auth. */
api.get("/health", (c) =>
  c.json({
    ok: true,
    data: { status: "healthy", db: "d1", time: nowIso() },
  }),
);

/** GET /api/login - verifies the admin key without changing any state. */
api.get("/login", requireAdmin, (c) =>
  c.json({
    ok: true,
    data: { authenticated: true, time: nowIso() },
  }),
);

/** GET /api/providers - the public catalog with commercial-safe badges (no secrets involved). */
api.get("/providers", requireAdmin, (c) => {
  const byCategory: Record<ProviderSpec["category"], ProviderSpec[]> = {
    hosting: providerCatalog.filter((p) => p.category === "hosting"),
    storage: providerCatalog.filter((p) => p.category === "storage"),
    email: providerCatalog.filter((p) => p.category === "email"),
    database: providerCatalog.filter((p) => p.category === "database"),
  };
  return c.json({ ok: true, data: { providers: providerCatalog, byCategory } });
});

/** GET /api/connections - stored provider connections, credentials masked. */
api.get("/connections", requireAdmin, async (c: ApiContext) => {
  const rows = await c.env.DB
    .prepare("SELECT id, provider_id, label, enabled, status, last_checked_at, created_at FROM provider_connections ORDER BY created_at DESC")
    .all<Record<string, unknown>>();
  const views = (rows.results ?? []).flatMap((raw: Record<string, unknown>) => {
    const spec = getProviderSpec(String(raw.provider_id) as never);
    if (!spec) return [];
    return [connectionView(raw, spec)];
  });
  return c.json({ ok: true, data: { connections: views } });
});

/** POST /api/connections - store a provider connection with AES-256-GCM sealed credentials. */
api.post("/connections", requireAdmin, async (c: ApiContext) => {
  const input = parseOrThrow(CreateProviderInputSchema, await c.req.json().catch(() => null));
  const spec = getProviderSpec(input.providerId as never);
  if (!spec) throw new BadRequestError(`unknown provider: ${input.providerId}`);

  // every declared field must be present before sealing (optional ones may be left empty)
  const missing = spec.fields.filter((f) => !f.optional && !input.credentials[f.name]);
  if (missing.length) {
    throw new BadRequestError(`missing required fields: ${missing.map((f) => f.name).join(", ")}`);
  }

  const cipher = await sealCredentials(input.credentials, c.env.FTD_MASTER_KEY);
  const row = {
    id: newId(),
    providerId: input.providerId,
    label: input.label ?? null,
    enabled: 1,
    status: "connected",
    createdAt: nowIso(),
  };
  await c.env.DB
    .prepare(
      "INSERT INTO provider_connections (id, provider_id, label, credentials_cipher, enabled, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.providerId, row.label, cipher, row.enabled, row.status, row.createdAt, row.createdAt)
    .run();
  await c.env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind(
      "provider.create",
      `${input.providerId} added with ${spec.fields.length} sealed credential fields`,
      row.createdAt,
    )
    .run();
  return c.json(
    {
      ok: true,
      data: connectionView(
        { id: row.id, provider_id: row.providerId, label: row.label, enabled: row.enabled, status: row.status, created_at: row.createdAt },
        spec,
      ),
    },
    201,
  );
});

/** GET /api/connections/:id/verify - decrypts, checks shape, updates status; never returns secrets. */
api.get("/connections/:id/verify", requireAdmin, async (c: ApiContext) => {
  const raw = await c.env.DB
    .prepare("SELECT id, provider_id, credentials_cipher FROM provider_connections WHERE id = ?")
    .bind(c.req.param("id"))
    .first<Record<string, unknown>>();
  if (!raw) throw new HttpError(404, "connection not found", "NOT_FOUND");
  const spec = getProviderSpec(String(raw.provider_id) as never);
  if (!spec) throw new HttpError(500, "connection references unknown provider", "INTERNAL");
  let status: ProviderConnectionView["status"] = "connected";
  try {
    const opened = await openCredentials(String(raw.credentials_cipher), c.env.FTD_MASTER_KEY);
    const missing = spec.fields.filter((f) => !f.optional && !opened[f.name]);
    if (missing.length) status = "error";
  } catch {
    status = "error";
  }
  const now = nowIso();
  await c.env.DB
    .prepare("UPDATE provider_connections SET status = ?, last_checked_at = ?, updated_at = ? WHERE id = ?")
    .bind(status, now, now, String(raw.id))
    .run();
  return c.json({ ok: true, data: { id: String(raw.id), status, verifiedAt: now } });
});

/** PATCH /api/connections/:id - label / enable / re-seal credentials. */
api.patch("/connections/:id", requireAdmin, async (c: ApiContext) => {
  const raw = await c.env.DB
    .prepare("SELECT id, label, enabled, credentials_cipher FROM provider_connections WHERE id = ?")
    .bind(c.req.param("id"))
    .first<Record<string, unknown>>();
  if (!raw) throw new HttpError(404, "connection not found", "NOT_FOUND");
  const input = parseOrThrow(UpdateProviderInputSchema, await c.req.json().catch(() => null));

  const nextLabel = input.label ?? (raw.label ? String(raw.label) : null);
  const nextEnabled = input.enabled ?? raw.enabled === 1;
  let cipher = String(raw.credentials_cipher);
  if (input.credentials) {
    cipher = await sealCredentials(input.credentials, c.env.FTD_MASTER_KEY);
  }
  await c.env.DB
    .prepare("UPDATE provider_connections SET label = ?, enabled = ?, credentials_cipher = ?, updated_at = ? WHERE id = ?")
    .bind(nextLabel, nextEnabled ? 1 : 0, cipher, nowIso(), String(raw.id))
    .run();
  return c.json({ ok: true, data: { id: String(raw.id), updated: true } });
});

/** DELETE /api/connections/:id - forget connection and its sealed secrets. */
api.delete("/connections/:id", requireAdmin, async (c: ApiContext) => {
  const raw = await c.env.DB
    .prepare("SELECT provider_id FROM provider_connections WHERE id = ?")
    .bind(c.req.param("id"))
    .first<Record<string, unknown>>();
  if (!raw) throw new HttpError(404, "connection not found", "NOT_FOUND");
  const id = c.req.param("id");
  // rows that point at the connection must not outlive it: its Auto-Shield
  // configurations are removed with it and targets fall back to manual usage.
  // A failover group keeps the id so its targets and history survive; the
  // dashboard asks for a new Cloudflare connection (PATCH connectionId).
  const count = async (sql: string) =>
    ((await c.env.DB.prepare(sql).bind(id).first<{ n: number }>())?.n ?? 0);
  const shieldZonesRemoved = await count("SELECT COUNT(*) AS n FROM shield_zones WHERE connection_id = ?");
  const groupsNeedingConnection = await count("SELECT COUNT(*) AS n FROM failover_groups WHERE connection_id = ?");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM provider_connections WHERE id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM shield_zones WHERE connection_id = ?").bind(id),
    c.env.DB.prepare("UPDATE failover_targets SET connection_id = NULL, updated_at = ? WHERE connection_id = ?").bind(nowIso(), id),
  ]);
  const consequences = [
    shieldZonesRemoved ? `${shieldZonesRemoved} Auto-Shield configuration(s) removed` : "",
    groupsNeedingConnection ? `${groupsNeedingConnection} failover group(s) need a new Cloudflare connection` : "",
  ].filter(Boolean);
  await c.env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind(
      "provider.delete",
      `${String(raw.provider_id)} removed${consequences.length ? `; ${consequences.join("; ")}` : ""}`,
      nowIso(),
    )
    .run();
  return c.json({
    ok: true,
    data: { id, deleted: true, shieldZonesRemoved, groupsNeedingConnection },
  });
});

/** GET /api/overview - dashboard counters for the overview cards. */
api.get("/overview", requireAdmin, async (c: ApiContext) => {
  // category is catalog metadata, not a column: group in JS after the fetch
  const rows = await c.env.DB
    .prepare("SELECT provider_id, enabled FROM provider_connections")
    .all<{ provider_id: string; enabled: number }>();
  const byCategory = new Map<string, { total: number; enabled: number }>();
  for (const row of rows.results ?? []) {
    const spec = getProviderSpec(row.provider_id as never);
    const category = spec?.category ?? "hosting";
    const entry = byCategory.get(category) ?? { total: 0, enabled: 0 };
    entry.total += 1;
    if (row.enabled === 1) entry.enabled += 1;
    byCategory.set(category, entry);
  }
  const single = async (sql: string, ...binds: unknown[]): Promise<number> => {
    const hit = await c.env.DB.prepare(sql).bind(...binds).first<{ n: number }>();
    return hit?.n ?? 0;
  };
  const overview: OverviewStats = {
    providersByCategory: [...byCategory.entries()].map(([category, counts]) => ({
      category: category as OverviewStats["providersByCategory"][number]["category"],
      total: counts.total,
      enabled: counts.enabled,
    })),
    failoverRulesTotal: await single("SELECT COUNT(*) AS n FROM failover_rules"),
    usageEvents24h: await single(
      "SELECT COUNT(*) AS n FROM usage_events WHERE created_at > ?",
      hoursAgoIso(24),
    ),
    auditEntries7d: await single(
      "SELECT COUNT(*) AS n FROM audit_log WHERE created_at > ?",
      daysAgoIso(7),
    ),
    watchdogRuns24h: await single(
      "SELECT COUNT(*) AS n FROM watchdog_runs WHERE ran_at > ?",
      hoursAgoIso(24),
    ),
    failoverGroups: await single("SELECT COUNT(*) AS n FROM failover_groups"),
    shieldedZones: await single("SELECT COUNT(*) AS n FROM shield_zones"),
    keepaliveTargets: await single("SELECT COUNT(*) AS n FROM keepalive_targets"),
  };
  return c.json({ ok: true, data: overview });
});

/** GET /api/audit - recent audit trail for the dashboard. */
api.get("/audit", requireAdmin, async (c: ApiContext) => {
  const rows = await c.env.DB
    .prepare("SELECT id, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT 25")
    .all<{ id: number; action: string; detail: string; created_at: string }>();
  return c.json({ ok: true, data: { entries: rows.results ?? [] } });
});

// Slice 2 engines: Auto-Shield, DNS failover, Supabase keep-alive and the watchdog.
api.route("/shield", shield);
api.route("/failover", failover);
api.route("/keepalive", keepalive);
api.route("/watchdog", watchdog);

// Slice 3: app keys, storage pool, email pool and the /api/v1 runtime for @ftd/sdk.
api.route("/app-keys", appkeys);
api.route("/storage", storage);
api.route("/email", email);
api.route("/v1", v1);

// Slice 4: site & repo scanner.
api.route("/scanner", scanner);

export default api;
