import { applyD1Migrations, env, SELF } from "cloudflare:test";
import type { Env } from "../src/db/index.js";

/**
 * Shared setup for the workerd tests: every test file gets an isolated D1 that
 * all migration files are applied to, plus a global `fetch` mock for the
 * outbound APIs the engines call (Cloudflare, Vercel, Netlify, Supabase).
 *
 * The installed @cloudflare/vitest-plugin does not ship `fetchMock`, but the
 * main Worker runs in the same isolate as the tests, so replacing
 * `globalThis.fetch` intercepts the Worker's outbound requests as well.
 */
type Migration = { name: string; queries: string[] };

export const testEnv = env as unknown as Env & { TEST_MIGRATIONS: Migration[] };
export const ADMIN_KEY = testEnv.FTD_ADMIN_KEY;
export const CF = "https://api.cloudflare.com/client/v4";
export const NOW_ISO = "2026-12-20T10:00:00.000Z";
export const GB = 1024 ** 3;

/** Applies every file in apps/api/migrations (0000_*, 0001_*, ...) in journal order. */
export async function applyAllMigrations(): Promise<void> {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
}

export type MockRequest = { method: string; url: string; headers: Record<string, string>; body: string | null };
export type MockReply =
  | number
  /** raw response body (use `cfOk()` / `cfError()` for Cloudflare envelopes) */
  | string
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | ((request: MockRequest) => number | string | { status?: number; body?: unknown; headers?: Record<string, string> });

type Route = { method: string; url: string; reply: MockReply; remaining: number };

/**
 * Minimal fetch mock: exact method + URL routes (a trailing `*` matches any
 * suffix, for URLs containing random ids), every call recorded, unexpected
 * calls throw.
 */
class FetchMock {
  readonly calls: MockRequest[] = [];
  private routes: Route[] = [];
  private original: typeof fetch | null = null;

  install(): void {
    this.original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => this.handle(input, init)) as typeof fetch;
  }

  uninstall(): void {
    if (this.original) globalThis.fetch = this.original;
    this.original = null;
  }

  /** Registers `times` responses for an exact method + URL. */
  on(method: string, url: string, reply: MockReply, times = 1): this {
    this.routes.push({ method: method.toUpperCase(), url, reply, remaining: times });
    return this;
  }

  private async handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const call: MockRequest = {
      method,
      url,
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === "string" ? init.body : null,
    };
    this.calls.push(call);
    const route = this.routes.find((r) => {
      if (r.remaining <= 0 || r.method !== method) return false;
      return r.url.endsWith("*") ? url.startsWith(r.url.slice(0, -1)) : r.url === url;
    });
    if (!route) throw new Error(`unexpected outbound request ${method} ${url}`);
    route.remaining -= 1;
    const reply = typeof route.reply === "function" ? route.reply(call) : route.reply;
    const status = typeof reply === "number" ? reply : typeof reply === "string" ? 200 : (reply.status ?? 200);
    const payload = typeof reply === "number" ? "" : typeof reply === "string" ? reply : (reply.body ?? "");
    const responseHeaders = typeof reply === "object" && reply !== null && "headers" in reply ? (reply.headers ?? { "content-type": "application/json" }) : { "content-type": "application/json" };
    return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), { status, headers: responseHeaders });
  }

  /** Routes that were registered but never called. */
  pending(): string[] {
    return this.routes.filter((r) => r.remaining > 0).map((r) => `${r.method} ${r.url} x${r.remaining}`);
  }

  reset(): void {
    this.routes = [];
    this.calls.length = 0;
  }
}

export const fetchMock = new FetchMock();

/** A successful Cloudflare envelope. */
export function cfOk(result: unknown): string {
  return JSON.stringify({ success: true, errors: [], messages: [], result });
}

/** A failed Cloudflare envelope (what a missing token scope looks like). */
export function cfError(status: number, code: number, message: string): { status: number; body: string } {
  return { status, body: JSON.stringify({ success: false, errors: [{ code, message }] }) };
}

export type ApiResult<T> = { status: number; body: T };

export type ApiInit = Omit<RequestInit, "body"> & { body?: unknown };

/** Calls the Worker with the admin key; a body without a method defaults to POST. */
export async function api<T = Record<string, any>>(path: string, init: ApiInit = {}): Promise<ApiResult<T>> {
  const { body, headers, ...rest } = init;
  const method = rest.method ?? (body !== undefined ? "POST" : "GET");
  const res = await SELF.fetch(`http://localhost${path}`, {
    ...rest,
    method,
    headers: { "X-Admin-Key": ADMIN_KEY, "content-type": "application/json", ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

/** Inserts a provider connection whose credentials are sealed with the test master key. */
export async function seedConnection(
  id: string,
  providerId: string,
  credentials: Record<string, string>,
): Promise<void> {
  const { sealCredentials } = await import("../src/lib/crypto.js");
  const cipher = await sealCredentials(credentials, testEnv.FTD_MASTER_KEY);
  await testEnv.DB
    .prepare(
      "INSERT INTO provider_connections (id, provider_id, label, credentials_cipher, enabled, status, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 'connected', ?, ?)",
    )
    .bind(id, providerId, `test ${providerId}`, cipher, NOW_ISO, NOW_ISO)
    .run();
}

/** The Cloudflare Pages connection the engines use (account id + API token). */
export function seedCloudflareConnection(id = "cf-main"): Promise<void> {
  return seedConnection(id, "cloudflare_pages", { account_id: "acct-123", api_token: "cf-token-test" });
}

export async function count(table: string): Promise<number> {
  const row = await testEnv.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

/** Removes seeded provider connections (for suites that seed per test, not per file). */
export async function clearConnections(): Promise<void> {
  await testEnv.DB.prepare("DELETE FROM provider_connections").run();
}

/**
 * Empties the tables the engines write to. D1 state persists across the tests
 * of one file, so every test starts from a database with no groups, targets,
 * keep-alive projects, watchdog runs or audit entries.
 */
export async function clearTables(): Promise<void> {
  for (const table of [
    "failover_targets",
    "failover_groups",
    "keepalive_targets",
    "watchdog_runs",
    "shield_zones",
    "audit_log",
    // Slice 3 tables
    "upload_intents",
    "storage_buckets",
    "email_providers",
    "app_api_keys",
    // Slice 4 tables
    "site_scans",
  ]) {
    await testEnv.DB.prepare(`DELETE FROM ${table}`).run();
  }
}

export async function auditActions(): Promise<string[]> {
  const rows = await testEnv.DB.prepare("SELECT action FROM audit_log ORDER BY id ASC").all<{ action: string }>();
  return (rows.results ?? []).map((r) => r.action);
}

export function hoursAgoIso(hours: number, from = Date.now()): string {
  return new Date(from - hours * 3600_000).toISOString();
}
