import type { KeepaliveTargetView } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { openCredentials, sealCredentials } from "../lib/crypto.js";
import { newId, nowIso } from "../lib/util.js";
import { audit } from "./dns-switcher.js";

/**
 * Supabase keep-alive.
 *
 * Supabase pauses free projects after 7 days of low activity, so each registered
 * project is pinged every `pingIntervalHours` (default 72). With an anon key the
 * ping is an authenticated REST request to PostgREST (`/rest/v1/` by default, or
 * `pingPath` such as `/rest/v1/notes?select=id&limit=1` to hit a real table);
 * without one it is a lightweight GET on the health endpoint.
 */

export type KeepaliveRow = {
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
};

const COLUMNS =
  "id, label, url, anon_key_cipher, ping_path, ping_interval_hours, status, last_ping_at, last_attempt_at, last_latency_ms, last_error, enabled, created_at, updated_at";

/** A failed ping is retried at most this often, not on every 15-minute sweep. */
export const RETRY_AFTER_FAILURE_MS = 60 * 60_000;

export const DEFAULT_REST_PATH = "/rest/v1/";
export const DEFAULT_HEALTH_PATH = "/auth/v1/health";

export type PingMode = "rest" | "health";

export function pingModeOf(row: Pick<KeepaliveRow, "anon_key_cipher">): PingMode {
  return row.anon_key_cipher ? "rest" : "health";
}

export function pingPathOf(row: Pick<KeepaliveRow, "anon_key_cipher" | "ping_path">): string {
  return row.ping_path ?? (pingModeOf(row) === "rest" ? DEFAULT_REST_PATH : DEFAULT_HEALTH_PATH);
}

/**
 * When the next ping is due. Null means "due on the next sweep" (never pinged
 * yet) or "not scheduled" (disabled); the watchdog decides with `isDue`.
 */
export function nextPingAt(row: KeepaliveRow): string | null {
  if (row.enabled !== 1 || !row.last_ping_at) return null;
  const anchorMs = Date.parse(row.last_ping_at);
  if (Number.isNaN(anchorMs)) return null;
  return new Date(anchorMs + row.ping_interval_hours * 3600_000).toISOString();
}

export function keepaliveView(row: KeepaliveRow): KeepaliveTargetView {
  const status = row.status === "ok" || row.status === "error" ? row.status : "never";
  return {
    id: row.id,
    label: row.label,
    url: row.url,
    pingMode: pingModeOf(row),
    pingPath: pingPathOf(row),
    pingIntervalHours: row.ping_interval_hours,
    hasAnonKey: Boolean(row.anon_key_cipher),
    status,
    lastPingAt: row.last_ping_at,
    lastAttemptAt: row.last_attempt_at,
    lastLatencyMs: row.last_latency_ms,
    lastError: row.last_error,
    nextPingAt: nextPingAt(row),
    enabled: row.enabled === 1,
  };
}

/**
 * Due when the target has never been pinged or the interval has elapsed since
 * the last successful ping. After a failure only the retry delay has to pass,
 * so a broken project is retried hourly instead of on every 15-minute sweep.
 */
export function isDue(row: KeepaliveRow, now = new Date()): boolean {
  if (row.enabled !== 1) return false;
  const next = nextPingAt(row);
  if (next && now.getTime() < Date.parse(next)) return false;
  if (row.last_attempt_at && row.last_attempt_at > (row.last_ping_at ?? "")) {
    return now.getTime() - Date.parse(row.last_attempt_at) >= RETRY_AFTER_FAILURE_MS;
  }
  return true;
}

async function loadRows(env: Env): Promise<KeepaliveRow[]> {
  const rows = await env.DB.prepare(`SELECT ${COLUMNS} FROM keepalive_targets ORDER BY created_at ASC`).all<KeepaliveRow>();
  return rows.results ?? [];
}

export async function loadKeepalive(env: Env, id: string): Promise<KeepaliveRow | null> {
  return env.DB.prepare(`SELECT ${COLUMNS} FROM keepalive_targets WHERE id = ?`).bind(id).first<KeepaliveRow>();
}

export type PingOutcome = { id: string; label: string; action: "pinged" | "skipped" | "error"; detail: string; attempted: boolean };

/** Sends one ping and records attempt time, result and latency. */
export async function pingTarget(env: Env, row: KeepaliveRow, now = new Date()): Promise<PingOutcome> {
  const mode = pingModeOf(row);
  const path = pingPathOf(row);
  const url = `${row.url.replace(/\/+$/, "")}${path}`;
  const started = Date.now();
  let ok = false;
  let detail: string;
  try {
    const headers: Record<string, string> = { "user-agent": "FTD-Watchdog/1.0", accept: "application/json" };
    if (mode === "rest") {
      const key = (await openCredentials(String(row.anon_key_cipher), env.FTD_MASTER_KEY)).anon_key ?? "";
      headers.apikey = key;
      headers.authorization = `Bearer ${key}`;
    }
    const response = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(10000), redirect: "follow" });
    await response.body?.cancel();
    ok = response.status >= 200 && response.status < 300;
    detail = ok ? `${mode === "rest" ? "REST" : "Health"} ping answered HTTP ${response.status} in ${Date.now() - started} ms.` : `Supabase answered HTTP ${response.status} for ${path}.`;
  } catch (err) {
    detail = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "Ping timed out after 10 s." : `Ping failed: ${err instanceof Error ? err.message : "network error"}`;
  }
  const latencyMs = Date.now() - started;
  const ts = now.toISOString();
  if (ok) {
    await env.DB
      .prepare("UPDATE keepalive_targets SET status = 'ok', last_ping_at = ?, last_attempt_at = ?, last_latency_ms = ?, last_error = NULL, updated_at = ? WHERE id = ?")
      .bind(ts, ts, latencyMs, ts, row.id)
      .run();
  } else {
    await env.DB
      .prepare("UPDATE keepalive_targets SET status = 'error', last_attempt_at = ?, last_latency_ms = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .bind(ts, latencyMs, detail, ts, row.id)
      .run();
  }
  return { id: row.id, label: row.label, action: ok ? "pinged" : "error", detail, attempted: true };
}

/** Pings every due target; returns an entry per registered target (skipped ones included). */
export async function pingDueTargets(env: Env, now = new Date()): Promise<PingOutcome[]> {
  const rows = await loadRows(env);
  const outcomes: PingOutcome[] = [];
  for (const row of rows) {
    if (!isDue(row, now)) {
      const next = nextPingAt(row);
      outcomes.push({ id: row.id, label: row.label, action: "skipped", detail: row.enabled !== 1 ? "Disabled." : next ? `Not due yet; next ping ${next}.` : "Not due.", attempted: false });
      continue;
    }
    try {
      outcomes.push(await pingTarget(env, row, now));
    } catch (err) {
      outcomes.push({ id: row.id, label: row.label, action: "error", detail: err instanceof Error ? err.message : "ping failed", attempted: true });
    }
  }
  return outcomes;
}

/** Stores a new keep-alive target; the anon key is sealed before it touches D1. */
export async function createKeepalive(
  env: Env,
  input: { label: string; url: string; anonKey?: string | undefined; pingPath?: string | undefined; pingIntervalHours: number },
): Promise<KeepaliveTargetView> {
  const cipher = input.anonKey ? await sealCredentials({ anon_key: input.anonKey }, env.FTD_MASTER_KEY) : null;
  const id = newId();
  const now = nowIso();
  await env.DB
    .prepare(
      "INSERT INTO keepalive_targets (id, label, url, anon_key_cipher, ping_path, ping_interval_hours, status, last_ping_at, last_attempt_at, last_latency_ms, last_error, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'never', NULL, NULL, NULL, NULL, 1, ?, ?)",
    )
    .bind(id, input.label, input.url.replace(/\/+$/, ""), cipher, input.pingPath ?? null, input.pingIntervalHours, now, now)
    .run();
  await audit(env, "keepalive.create", `${input.label} (${input.url}) every ${input.pingIntervalHours} h, ${cipher ? "REST" : "health"} ping`);
  const row = await loadKeepalive(env, id);
  if (!row) throw new Error("keepalive target vanished after insert");
  return keepaliveView(row);
}
