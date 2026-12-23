import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { api, applyAllMigrations, auditActions, CF, cfError, cfOk, clearTables, count, fetchMock, NOW_ISO, seedCloudflareConnection, seedConnection, testEnv } from "./helpers.js";

/**
 * Auto-Shield against mocked Cloudflare responses: the dry run must show the
 * exact requests, a real apply must send them and audit every rule, and a
 * missing token scope must become a clear per-rule error.
 */
const ZONE = "zone-1";
const READS = {
  zone: `/zones/${ZONE}`,
  bot: `/zones/${ZONE}/bot_management`,
  hotlink: `/zones/${ZONE}/settings/hotlink_protection`,
  rateLimit: `/zones/${ZONE}/rulesets/phases/http_ratelimit/entrypoint`,
  cache: `/zones/${ZONE}/rulesets/phases/http_request_cache_settings/entrypoint`,
};

const RATE_LIMIT_RULE = {
  action: "block",
  description: "FTD Auto-Shield: rate limit /api",
  enabled: true,
  expression: 'starts_with(http.request.uri.path, "/api")',
  ratelimit: { characteristics: ["ip.src"], period: 10, requests_per_period: 50, mitigation_timeout: 10 },
};

const CACHE_RULE = {
  action: "set_cache_settings",
  description: "FTD Auto-Shield: edge cache /api",
  enabled: true,
  expression: 'starts_with(http.request.uri.path, "/api")',
  action_parameters: { cache: true, edge_ttl: { mode: "respect_origin", default: 300 } },
};

type ReadOptions = {
  fightMode?: boolean;
  hotlink?: string;
  /** "missing" = the zone has no ruleset for the phase (404), "forbidden" = the token lacks the scope */
  rateLimit?: unknown | "missing" | "forbidden";
  cache?: unknown | "missing" | "forbidden";
};

const userCacheRuleset = {
  id: "rs-cache",
  name: "default",
  phase: "http_request_cache_settings",
  version: "1",
  rules: [{ id: "r-user", action: "set_cache_settings", description: "user rule", enabled: true, expression: 'http.host eq "example.com"' }],
};

function mockEntrypoint(path: string, value: unknown | "missing" | "forbidden") {
  if (value === "missing") {
    fetchMock.on("GET", `${CF}${path}`, cfError(404, 7000, "Could not find a ruleset for the phase"));
  } else if (value === "forbidden") {
    fetchMock.on("GET", `${CF}${path}`, cfError(403, 9109, "Unauthorized to access requested resource"));
  } else {
    fetchMock.on("GET", `${CF}${path}`, cfOk(value));
  }
}

type RuleToggle = Partial<Record<"botFight" | "hotlink" | "rateLimit" | "edgeCache", boolean>>;

/** The reads Auto-Shield performs before it plans anything (only for the selected rules). */
function mockZoneReads(options: ReadOptions & { selected?: RuleToggle }) {
  const selected = { botFight: true, hotlink: true, rateLimit: true, edgeCache: true, ...options.selected };
  fetchMock.on("GET", `${CF}${READS.zone}`, cfOk({ id: ZONE, name: "example.com", status: "active" }));
  if (selected.botFight) fetchMock.on("GET", `${CF}${READS.bot}`, cfOk({ fight_mode: options.fightMode ?? false }));
  if (selected.hotlink) fetchMock.on("GET", `${CF}${READS.hotlink}`, cfOk({ id: "hotlink_protection", value: options.hotlink ?? "off" }));
  if (selected.rateLimit) mockEntrypoint(READS.rateLimit, options.rateLimit ?? "missing");
  if (selected.edgeCache) mockEntrypoint(READS.cache, options.cache ?? userCacheRuleset);
}

/** The state of a zone where a previous apply installed both rules. */
function shieldedState(): ReadOptions {
  return {
    fightMode: true,
    hotlink: "on",
    rateLimit: { id: "rs-rl", name: "http_ratelimit", phase: "http_ratelimit", version: "1", rules: [{ id: "r-rl", ...RATE_LIMIT_RULE }] },
    cache: { ...userCacheRuleset, version: "2", rules: [...userCacheRuleset.rules, { id: "r-cache", ...CACHE_RULE }] },
  };
}

const applyInput = (extra: Record<string, unknown> = {}) => ({ connectionId: "cf-main", zoneId: ZONE, ...extra });

beforeAll(async () => {
  await applyAllMigrations();
  await seedCloudflareConnection();
  fetchMock.install();
});

afterEach(() => {
  // every registered response must have been consumed by the request it was registered for;
  // reset first so a failing test never leaks its routes into the next one
  const pending = fetchMock.pending();
  fetchMock.reset();
  expect(pending).toEqual([]);
});

afterAll(() => {
  fetchMock.uninstall();
});

describe("auto-shield", () => {
  it("dry run shows the exact Cloudflare requests and changes nothing", async () => {
    mockZoneReads({});
    const { status, body } = await api("/api/shield/apply", { body: applyInput({ dryRun: true }) });
    expect(status).toBe(200);
    const data = body.data;
    expect(data).toMatchObject({ dryRun: true, zoneId: ZONE, zoneName: "example.com", results: [], warnings: [] });
    const byRule = Object.fromEntries(data.plan.map((step: { rule: string }) => [step.rule, step])) as Record<string, any>;
    expect(byRule.bot_fight).toMatchObject({ change: "update", request: { method: "PUT", url: `${CF}${READS.bot}`, body: { fight_mode: true } } });
    expect(byRule.hotlink).toMatchObject({ change: "update", request: { method: "PATCH", url: `${CF}${READS.hotlink}`, body: { value: "on" } } });
    expect(byRule.rate_limit).toMatchObject({ change: "create", request: { method: "PUT", url: `${CF}${READS.rateLimit}`, body: { rules: [RATE_LIMIT_RULE] } } });
    expect(byRule.edge_cache).toMatchObject({ change: "create", request: { method: "POST", url: `${CF}/zones/${ZONE}/rulesets/rs-cache/rules`, body: CACHE_RULE } });
    // Free plan limits: path-only expression, IP counting, 10 s period and mitigation timeout
    expect(RATE_LIMIT_RULE.expression).not.toContain("http.request.method");
    expect(RATE_LIMIT_RULE.ratelimit.characteristics).toEqual(["ip.src"]);
    // cf.colo.id must NOT be listed: Cloudflare's parameters reference marks it
    // "N/A (implicitly included)" - every counter is already scoped per colo,
    // and the Free plan allows the IP characteristic only (verified 2026-12)
    expect(RATE_LIMIT_RULE.ratelimit.characteristics).not.toContain("cf.colo.id");
    // the preview only read from Cloudflare
    expect(fetchMock.calls.map((call) => call.method)).toEqual(["GET", "GET", "GET", "GET", "GET"]);
    // a preview stores nothing and audits nothing
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM shield_zones").first<{ n: number }>()).toEqual({ n: 0 });
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("apply sends the planned requests, stores the zone and audits every rule", async () => {
    mockZoneReads({});
    fetchMock.on("PUT", `${CF}${READS.bot}`, cfOk({ fight_mode: true }));
    fetchMock.on("PATCH", `${CF}${READS.hotlink}`, cfOk({ id: "hotlink_protection", value: "on" }));
    fetchMock.on("PUT", `${CF}${READS.rateLimit}`, cfOk({ id: "rs-rl", name: "http_ratelimit", phase: "http_ratelimit", version: "1" }));
    fetchMock.on("POST", `${CF}/zones/${ZONE}/rulesets/rs-cache/rules`, cfOk({ id: "rs-cache", version: "2" }));

    const { status, body } = await api("/api/shield/apply", { body: applyInput() });
    expect(status).toBe(200);
    expect(body.data.dryRun).toBe(false);
    expect(body.data.results.map((r: { rule: string; status: string }) => [r.rule, r.status])).toEqual([
      ["bot_fight", "applied"],
      ["hotlink", "applied"],
      ["rate_limit", "applied"],
      ["edge_cache", "applied"],
    ]);
    expect(fetchMock.calls.map((call) => `${call.method} ${call.url.slice(CF.length)}`)).toEqual([
      `GET ${READS.zone}`,
      `GET ${READS.bot}`,
      `GET ${READS.hotlink}`,
      `GET ${READS.rateLimit}`,
      `GET ${READS.cache}`,
      `PUT ${READS.bot}`,
      `PATCH ${READS.hotlink}`,
      `PUT ${READS.rateLimit}`,
      `POST /zones/${ZONE}/rulesets/rs-cache/rules`,
    ]);
    // the stored token is sent as a bearer header
    expect(fetchMock.calls[1]?.headers.authorization).toBe("Bearer cf-token-test");

    const zone = await testEnv.DB
      .prepare("SELECT zone_name, rules, last_results, last_applied_at FROM shield_zones WHERE connection_id = ? AND zone_id = ?")
      .bind("cf-main", ZONE)
      .first<{ zone_name: string; rules: string; last_results: string; last_applied_at: string }>();
    expect(zone?.zone_name).toBe("example.com");
    expect(JSON.parse(zone!.rules)).toEqual({ botFight: true, hotlink: true, rateLimit: true, edgeCache: true });
    expect(JSON.parse(zone!.last_results)).toHaveLength(4);
    expect(zone?.last_applied_at).toBeTruthy();

    const audit = await testEnv.DB.prepare("SELECT action, detail FROM audit_log WHERE action LIKE 'shield.%' ORDER BY id").all<{ action: string; detail: string }>();
    expect((audit.results ?? []).map((r) => r.action)).toEqual([
      "shield.rule.bot_fight",
      "shield.rule.hotlink",
      "shield.rule.rate_limit",
      "shield.rule.edge_cache",
      "shield.apply",
    ]);
    expect(audit.results?.[2]?.detail).toContain("example.com: Rate Limiting Rule - applied");

    // the status endpoint re-reads the live state from Cloudflare
    mockZoneReads(shieldedState());
    const statusRes = await api(`/api/shield/status?connectionId=cf-main&zoneId=${ZONE}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data).toMatchObject({ zoneName: "example.com" });
    expect(statusRes.body.data.rules.map((r: { rule: string; state: string }) => [r.rule, r.state])).toEqual([
      ["bot_fight", "on"],
      ["hotlink", "on"],
      ["rate_limit", "on"],
      ["edge_cache", "on"],
    ]);
    expect(statusRes.body.data.configured).toMatchObject({ rateLimitPathPrefix: "/api", rateLimitRequestsPerPeriod: 50, cachePathPrefix: "/api", cacheTtlSeconds: 300 });

    const zones = await api("/api/shield");
    expect(zones.body.data.zones).toHaveLength(1);
    expect(zones.body.data.zones[0]).toMatchObject({ zoneId: ZONE, zoneName: "example.com" });
  });

  it("a second apply changes nothing when every rule is already active", async () => {
    mockZoneReads(shieldedState());
    // no write routes are registered: any write would fail against the mock
    const { status, body } = await api("/api/shield/apply", { body: applyInput() });
    expect(status).toBe(200);
    expect(body.data.plan.map((step: { change: string }) => step.change)).toEqual(["noop", "noop", "noop", "noop"]);
    expect(body.data.results.map((r: { status: string }) => r.status)).toEqual(["already_active", "already_active", "already_active", "already_active"]);
    // the stored row is updated in place, not duplicated
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM shield_zones").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("reports a missing token scope per rule and still applies the other rules", async () => {
    mockZoneReads({});
    fetchMock.on("PUT", `${CF}${READS.bot}`, cfError(403, 9109, "Unauthorized to access requested resource"));
    fetchMock.on("PATCH", `${CF}${READS.hotlink}`, cfOk({ id: "hotlink_protection", value: "on" }));
    fetchMock.on("PUT", `${CF}${READS.rateLimit}`, cfOk({ id: "rs-rl", version: "1" }));
    fetchMock.on("POST", `${CF}/zones/${ZONE}/rulesets/rs-cache/rules`, cfOk({ id: "rs-cache", version: "3" }));

    const { body } = await api("/api/shield/apply", { body: applyInput() });
    const bot = body.data.results.find((r: { rule: string }) => r.rule === "bot_fight");
    expect(bot.status).toBe("error");
    expect(bot.cfCode).toBe(9109);
    expect(bot.detail).toMatch(/403/);
    expect(bot.detail).toMatch(/Bot Management/);
    expect(body.data.results.filter((r: { status: string }) => r.status === "applied")).toHaveLength(3);
  });

  it("never writes to a phase whose existing rules it could not read", async () => {
    const selected = { rateLimit: true, botFight: false, hotlink: false, edgeCache: false };
    // only the rate-limit read is registered: a deselected rule must not cost an API call
    mockZoneReads({ rateLimit: "forbidden", selected });
    const { body } = await api("/api/shield/apply", { body: applyInput({ rules: selected }) });
    expect(fetchMock.calls.map((call) => call.url.slice(CF.length))).toEqual([READS.zone, READS.rateLimit]);
    const step = body.data.plan.find((s: { rule: string }) => s.rule === "rate_limit");
    expect(step).toMatchObject({ change: "blocked", request: null });
    const result = body.data.results.find((r: { rule: string }) => r.rule === "rate_limit");
    expect(result.status).toBe("error");
    expect(result.detail).toMatch(/could not read the current rate limiting rule state/i);
    expect(body.data.results.filter((r: { status: string }) => r.status === "skipped")).toHaveLength(3);
  });

  it("updates an existing FTD rule instead of adding a second one", async () => {
    mockZoneReads({ ...shieldedState(), selected: { rateLimit: true, botFight: false, hotlink: false, edgeCache: false } });
    fetchMock.on("PATCH", `${CF}/zones/${ZONE}/rulesets/rs-rl/rules/r-rl`, cfOk({ id: "rs-rl", version: "2" }));
    const { body } = await api("/api/shield/apply", {
      body: applyInput({ rateLimitRequestsPerPeriod: 20, rules: { rateLimit: true, botFight: false, hotlink: false, edgeCache: false } }),
    });
    const step = body.data.plan.find((s: { rule: string }) => s.rule === "rate_limit");
    expect(step.change).toBe("update");
    expect(step.request).toMatchObject({ method: "PATCH", url: `${CF}/zones/${ZONE}/rulesets/rs-rl/rules/r-rl` });
    expect(step.request.body.ratelimit.requests_per_period).toBe(20);
    expect(body.data.results.find((r: { rule: string }) => r.rule === "rate_limit").status).toBe("applied");
  });

  it("lists the zones the stored token can see", async () => {
    fetchMock.on(
      "GET",
      `${CF}/zones?per_page=50&page=1`,
      cfOk([
        { id: "zone-1", name: "example.com", status: "active" },
        { id: "zone-2", name: "example.org", status: "active" },
      ]),
    );
    const { status, body } = await api("/api/shield/zones?connectionId=cf-main");
    expect(status).toBe(200);
    expect(body.data.zones).toEqual([
      { id: "zone-1", name: "example.com", status: "active" },
      { id: "zone-2", name: "example.org", status: "active" },
    ]);
  });

  it("only accepts Cloudflare connections", async () => {
    await seedConnection("vercel-1", "vercel", { access_token: "vercel-token" });
    const { status, body } = await api("/api/shield/apply", { body: applyInput({ connectionId: "vercel-1", dryRun: true }) });
    expect(status).toBe(400);
    expect(body.code).toBe("NOT_A_CLOUDFLARE_CONNECTION");
    const missing = await api("/api/shield/apply", { body: applyInput({ connectionId: "nope", dryRun: true }) });
    expect(missing.status).toBe(404);
  });
});

/**
 * Slice 3 polish: untracking a single zone must remove only its stored
 * configuration row - the Cloudflare connection and the live zone rules stay.
 */
describe("DELETE /api/shield/zones/:zoneId", () => {
  // earlier apply tests in this file may have stored zones; start clean
  beforeEach(async () => {
    await clearTables();
  });

  function seedZone(id: string, connectionId: string, zoneId: string, name: string | null) {
    return testEnv.DB
      .prepare(
        "INSERT INTO shield_zones (id, connection_id, zone_id, zone_name, rules, rate_limit_path_prefix, rate_limit_requests_per_period, cache_path_prefix, cache_ttl_seconds, last_results, last_applied_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, connectionId, zoneId, name, '{"botFight":true,"hotlink":true,"rateLimit":true,"edgeCache":true}', "/api", 50, "/api", 300, "[]", NOW_ISO, NOW_ISO, NOW_ISO)
      .run();
  }

  afterEach(async () => {
    await clearTables();
    fetchMock.reset();
  });

  it("untracks one zone (scoped to the connection) and audits it", async () => {
    await seedZone("sz-1", "cf-main", "zone-1", "example.com");
    await seedZone("sz-2", "cf-main", "zone-2", "example.org");
    await seedZone("sz-3", "cf-other", "zone-1", "example.com");

    const { status, body } = await api("/api/shield/zones/zone-1?connectionId=cf-main", { method: "DELETE" });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ zoneId: "zone-1", untracked: 1 });
    expect(body.data.note).toContain("stay active");
    // only the (cf-main, zone-1) row is gone
    expect(await count("shield_zones")).toBe(2);
    expect((await auditActions()).filter((a) => a === "shield.untrack")).toHaveLength(1);
  });

  it("without connectionId it untracks every stored row for the zone", async () => {
    await seedZone("sz-1", "cf-main", "zone-1", "example.com");
    await seedZone("sz-3", "cf-other", "zone-1", "example.com");
    const { status, body } = await api("/api/shield/zones/zone-1", { method: "DELETE" });
    expect(status).toBe(200);
    expect(body.data.untracked).toBe(2);
    expect(await count("shield_zones")).toBe(0);
  });

  it("404s for a zone that is not tracked", async () => {
    const { status, body } = await api("/api/shield/zones/zone-unknown", { method: "DELETE" });
    expect(status).toBe(404);
    expect(body.code).toBe("NOT_FOUND");
    expect(await count("audit_log")).toBe(0);
  });
});
