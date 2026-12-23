import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index.js";
import { openCredentials } from "../src/lib/crypto.js";
import { api, applyAllMigrations, auditActions, clearTables, fetchMock, hoursAgoIso, testEnv } from "./helpers.js";

/**
 * Supabase keep-alive + watchdog cron: the anon key is sealed, pings go to the
 * REST endpoint with the key, they are sent only when the interval has
 * elapsed, failures are retried after an hour, and the cron handler runs the
 * same sweep as POST /api/watchdog/run.
 */
const SUPABASE = "https://xyzcompany.supabase.co";
const REST = `${SUPABASE}/rest/v1/`;
const HEALTH = `${SUPABASE}/auth/v1/health`;
const ANON_KEY = "eyJhbGciOiJIUzI1NiJ9.test-anon-key.signature";
const HOUR = 3600_000;

type KeepaliveRow = {
  status: string;
  last_ping_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  anon_key_cipher: string | null;
  ping_interval_hours: number;
  enabled: number;
};

beforeAll(async () => {
  await applyAllMigrations();
  fetchMock.install();
});

beforeEach(async () => {
  // every sweep pings every due project, so each test must only see its own
  await clearTables();
});

afterEach(() => {
  const pending = fetchMock.pending();
  fetchMock.reset();
  expect(pending).toEqual([]);
});

afterAll(() => {
  fetchMock.uninstall();
});

async function addTarget(extra: Record<string, unknown> = {}) {
  const res = await api("/api/keepalive", { body: { label: "Blog database", url: SUPABASE, ...extra } });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; [key: string]: unknown };
}

function keepaliveRow(id: string): Promise<KeepaliveRow | null> {
  return testEnv.DB
    .prepare("SELECT status, last_ping_at, last_attempt_at, last_error, anon_key_cipher, ping_interval_hours, enabled FROM keepalive_targets WHERE id = ?")
    .bind(id)
    .first<KeepaliveRow>();
}

/** Rewrites a stored timestamp, as if time had passed since the last ping. */
async function setTimes(id: string, column: "last_ping_at" | "last_attempt_at", iso: string): Promise<void> {
  await testEnv.DB.prepare(`UPDATE keepalive_targets SET ${column} = ? WHERE id = ?`).bind(iso, id).run();
}

/** Moves a successful ping (attempt and success share one timestamp) into the past. */
async function ageLastPing(id: string, hours: number): Promise<void> {
  const iso = hoursAgoIso(hours);
  await setTimes(id, "last_ping_at", iso);
  await setTimes(id, "last_attempt_at", iso);
}

/** The Worker's Cron Trigger handler, exactly as Cloudflare invokes it. */
async function runCron(): Promise<void> {
  await worker.scheduled({} as ScheduledController, testEnv, {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);
}

const runNow = () => api("/api/watchdog/run", { method: "POST" });
const runs = async () => (await api("/api/watchdog/runs")).body.data.runs as Array<Record<string, any>>;

describe("supabase keep-alive", () => {
  it("stores the anon key sealed and pings the REST API with it", async () => {
    const target = await addTarget({ anonKey: ANON_KEY });
    expect(target).toMatchObject({
      label: "Blog database",
      url: SUPABASE,
      pingMode: "rest",
      pingPath: "/rest/v1/",
      hasAnonKey: true,
      status: "never",
      lastPingAt: null,
      lastAttemptAt: null,
      lastError: null,
      nextPingAt: null,
      pingIntervalHours: 72,
      enabled: true,
    });

    // the raw key never reaches D1, but the sealed value still opens it
    const row = (await keepaliveRow(target.id))!;
    expect(row.anon_key_cipher).not.toContain(ANON_KEY);
    expect(await openCredentials(String(row.anon_key_cipher), testEnv.FTD_MASTER_KEY)).toEqual({ anon_key: ANON_KEY });
    expect((await auditActions()).filter((action) => action.startsWith("keepalive."))).toEqual(["keepalive.create"]);

    fetchMock.on("GET", REST, 200);
    const ping = await api(`/api/keepalive/${target.id}/ping`, { method: "POST" });
    expect(ping.status).toBe(200);
    expect(ping.body.data.outcome).toMatchObject({ id: target.id, action: "pinged" });
    expect(ping.body.data.outcome.detail).toMatch(/^REST ping answered HTTP 200 in \d+ ms\.$/);
    expect(ping.body.data.target).toMatchObject({ status: "ok", lastError: null, hasAnonKey: true });

    // Supabase's PostgREST wants the key as both `apikey` and a bearer token
    const call = fetchMock.calls.find((c) => c.url === REST)!;
    expect(call.method).toBe("GET");
    expect(call.headers.apikey).toBe(ANON_KEY);
    expect(call.headers.authorization).toBe(`Bearer ${ANON_KEY}`);

    // the next ping is due 72 hours after the successful one
    const after = ping.body.data.target;
    expect(Date.parse(after.nextPingAt) - Date.parse(after.lastPingAt)).toBe(72 * HOUR);
    expect((await keepaliveRow(target.id))!.status).toBe("ok");
  });

  it("pings a target without a key on the health endpoint and sends no credentials", async () => {
    const target = await addTarget({ label: "API only" });
    expect(target).toMatchObject({ pingMode: "health", pingPath: "/auth/v1/health", hasAnonKey: false });

    fetchMock.on("GET", HEALTH, 200);
    const run = await runNow();
    expect(run.status).toBe(200);
    expect(run.body.data).toMatchObject({ trigger: "manual", status: "ok", pings: 1, providersChecked: 1, switches: 0 });
    expect(run.body.data.summary.keepalive).toEqual([expect.objectContaining({ id: target.id, label: "API only", action: "pinged" })]);
    expect(run.body.data.summary.keepalive[0].detail).toMatch(/^Health ping answered HTTP 200/);

    const call = fetchMock.calls.find((c) => c.url === HEALTH)!;
    expect(call.headers.apikey).toBeUndefined();
    expect(call.headers.authorization).toBeUndefined();
    expect((await keepaliveRow(target.id))!.status).toBe("ok");
  });

  it("pings only when the interval has elapsed", async () => {
    const target = await addTarget({ anonKey: ANON_KEY });
    const daily = await addTarget({ label: "Daily", anonKey: ANON_KEY, pingIntervalHours: 24, pingPath: "/rest/v1/notes?select=id&limit=1" });

    // never pinged: both are due on the first sweep
    fetchMock.on("GET", REST, 200);
    fetchMock.on("GET", `${SUPABASE}/rest/v1/notes?select=id&limit=1`, 200);
    const first = await runNow();
    expect(first.body.data.pings).toBe(2);
    expect(first.body.data.providersChecked).toBe(2);
    expect(fetchMock.calls.map((c) => c.url)).toEqual([REST, `${SUPABASE}/rest/v1/notes?select=id&limit=1`]);

    // the next sweep (15 minutes later) finds nothing due: no request leaves the Worker
    const second = await runNow();
    expect(second.body.data.pings).toBe(0);
    expect(second.body.data.summary.keepalive.map((k: { action: string }) => k.action)).toEqual(["skipped", "skipped"]);
    expect(second.body.data.summary.keepalive[0].detail).toMatch(/^Not due yet; next ping /);
    expect(fetchMock.calls).toHaveLength(2);

    // 71 hours after the last ping the 72-hour target is still not due; 20 hours is not enough for the daily one either
    await ageLastPing(target.id, 71);
    await ageLastPing(daily.id, 20);
    const third = await runNow();
    expect(third.body.data.pings).toBe(0);
    expect(fetchMock.calls).toHaveLength(2);

    // two hours later the 72-hour interval has passed; the daily one is still at 20 hours
    await ageLastPing(target.id, 73);
    fetchMock.on("GET", REST, 200);
    const fourth = await runNow();
    expect(fourth.body.data.pings).toBe(1);
    expect(fourth.body.data.summary.keepalive.map((k: { action: string }) => k.action)).toEqual(["pinged", "skipped"]);
    expect(fetchMock.calls.map((c) => c.url)).toEqual([REST, `${SUPABASE}/rest/v1/notes?select=id&limit=1`, REST]);

    // the daily target follows 24 hours after its own last ping
    await ageLastPing(daily.id, 25);
    fetchMock.on("GET", `${SUPABASE}/rest/v1/notes?select=id&limit=1`, 200);
    const fifth = await runNow();
    expect(fifth.body.data.pings).toBe(1);
    expect(fifth.body.data.summary.keepalive.map((k: { action: string }) => k.action)).toEqual(["skipped", "pinged"]);
  });

  it("records a failed ping and retries it after an hour instead of on every sweep", async () => {
    const target = await addTarget({ anonKey: ANON_KEY });

    fetchMock.on("GET", REST, 500);
    const failed = await runNow();
    expect(failed.body.data).toMatchObject({ status: "ok", pings: 1 });
    expect(failed.body.data.summary.keepalive[0]).toMatchObject({ action: "error" });
    expect(failed.body.data.summary.keepalive[0].detail).toBe("Supabase answered HTTP 500 for /rest/v1/.");
    const row = (await keepaliveRow(target.id))!;
    expect(row).toMatchObject({ status: "error", last_ping_at: null, last_error: "Supabase answered HTTP 500 for /rest/v1/." });
    expect(row.last_attempt_at).not.toBeNull();

    // the next sweeps do not hammer a broken project
    const soon = await runNow();
    expect(soon.body.data.pings).toBe(0);
    expect(soon.body.data.summary.keepalive[0].action).toBe("skipped");
    expect(fetchMock.calls).toHaveLength(1);

    // after the retry delay the ping is sent again
    await setTimes(target.id, "last_attempt_at", hoursAgoIso(1.1));
    fetchMock.on("GET", REST, 200);
    const retry = await runNow();
    expect(retry.body.data.pings).toBe(1);
    expect(retry.body.data.summary.keepalive[0].action).toBe("pinged");
    expect(await keepaliveRow(target.id)).toMatchObject({ status: "ok", last_error: null, last_ping_at: expect.any(String) });

    // a disabled target is never pinged
    const disabled = await api(`/api/keepalive/${target.id}`, { method: "PATCH", body: { enabled: false } });
    expect(disabled.body.data).toMatchObject({ enabled: false, nextPingAt: null });
    const idle = await runNow();
    expect(idle.body.data.pings).toBe(0);
    expect(idle.body.data.summary.keepalive[0]).toMatchObject({ action: "skipped", detail: "Disabled." });
    expect(fetchMock.calls).toHaveLength(2);
  });

  it("runs the same sweep from the cron handler and stores it as a cron run", async () => {
    const target = await addTarget({ anonKey: ANON_KEY });
    fetchMock.on("GET", REST, 200);
    await runCron();

    const history = await runs();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ trigger: "cron", status: "ok", pings: 1, providersChecked: 1, switches: 0, rulesTriggered: 0 });
    expect(Number.isNaN(Date.parse(history[0]!.ranAt))).toBe(false);
    expect(history[0]!.summary.keepalive[0]).toMatchObject({ id: target.id, action: "pinged" });
    expect((await keepaliveRow(target.id))!.last_ping_at).not.toBeNull();
    expect(typeof history[0]!.durationMs).toBe("number");

    // a manual run is stored next to it with its own trigger
    await runNow();
    const both = await runs();
    expect(both.map((run) => run.trigger)).toEqual(["manual", "cron"]);
    expect(both.map((run) => run.pings)).toEqual([0, 1]);
  });
});
