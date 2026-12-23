import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FailoverGroupView } from "@ftd/shared";
import {
  check,
  createGroup,
  dnsPatchBodies,
  DNS_CREATE,
  DNS_LIST,
  DNS_PATCH,
  groupInput,
  HOSTS,
  mockDns,
  mockPagesBuilds,
  mockSweep,
  NETLIFY_USER,
  PROBE_URL,
  seedHostingConnections,
  targetsOf,
  VERCEL_USER,
  ZONE,
} from "./failover-fixtures.js";
import { api, applyAllMigrations, auditActions, CF, cfError, cfOk, clearTables, count, fetchMock, GB, seedConnection, testEnv } from "./helpers.js";

/**
 * DNS auto-switcher against mocked Cloudflare / Vercel / Netlify responses:
 * the 85 % quota threshold, the commercial-safe filter, the cooldown window,
 * outages, the manual-usage fallback and manual switches.
 */
const CF_RECORD = (content: string) => ({ id: "rec-1", type: "CNAME", name: "www.example.com", content, proxied: true, ttl: 1 });
const minutesAgoIso = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

beforeAll(async () => {
  await applyAllMigrations();
  await seedHostingConnections();
  fetchMock.install();
});

beforeEach(async () => {
  // the watchdog evaluates every group, so each test must only see its own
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

describe("dns auto-switcher", () => {
  it("switches to the next host when the active host reaches the 85% threshold", async () => {
    const group = await createGroup();
    expect(group).toMatchObject({
      domain: "example.com",
      recordName: "www.example.com",
      proxied: true,
      thresholdPercent: 85,
      commercialSafeOnly: true,
      cooldownMinutes: 30,
      failureThreshold: 2,
      activeTargetId: group.targets[0]?.id,
      dnsRecord: { id: "rec-1", status: "managed", content: HOSTS.pages, proxied: true },
    });
    // priority order with the commercial-safe classification of each free tier
    expect(group.targets.map((t) => [t.providerId, t.priority, t.tier, t.isActive])).toEqual([
      ["cloudflare_pages", 1, "commercial_safe", true],
      ["netlify", 2, "commercial_safe", false],
      ["vercel", 3, "non_commercial", false],
    ]);
    expect(group.targets[0]?.eligible).toBe(false);
    expect(group.targets[0]?.ineligibleReason).toBe("not checked yet");
    expect(group.targets[1]?.usage).toMatchObject({ pct: 12, source: "manual", metric: "bytes" });
    expect(group.targets[2]?.usage).toMatchObject({ pct: 5, source: "manual" });

    // 424 of the 500 monthly builds = 84.8 %: under the threshold, nothing changes
    mockSweep({ builds: 424 });
    const healthy = await check(group.id);
    expect(healthy.status).toBe(200);
    expect(healthy.body.data.evaluation).toMatchObject({ groupId: group.id, domain: "example.com", checked: 3, action: "none", trouble: null });
    expect(healthy.body.data.evaluation.detail).toBe("Cloudflare Pages is healthy (usage 84.8%); no switch needed.");
    expect(dnsPatchBodies()).toEqual([]);

    // the Pages reading comes from the deployments API of the project derived from the health host
    const deploymentCalls = fetchMock.calls.filter((call) => call.url.includes("/pages/projects/my-site/deployments"));
    expect(deploymentCalls).toHaveLength(18);
    expect(deploymentCalls.every((call) => call.headers.authorization === "Bearer cf-token-test")).toBe(true);
    const pagesAfter = healthy.body.data.group.targets[0];
    expect(pagesAfter.usage).toMatchObject({ pct: 84.8, source: "api", metric: "builds" });
    expect(pagesAfter.usage.note).toBe("424 of 500 builds this month; bandwidth is unmetered on Pages Free.");
    expect(pagesAfter.health).toMatchObject({ status: "up", consecutiveFailures: 0, error: null });

    // 425 builds = exactly 85 %: the record is repointed to the next eligible host
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ builds: 425 });
    const switched = await check(group.id);
    expect(switched.body.data.evaluation).toMatchObject({
      action: "switched",
      trouble: "usage 85% reached the 85% threshold",
      switchedFrom: "Cloudflare Pages",
      switchedTo: "Netlify",
    });
    expect(switched.body.data.evaluation.detail).toBe("usage 85% reached the 85% threshold; switched Cloudflare Pages → Netlify.");
    expect(dnsPatchBodies()).toEqual([{ type: "CNAME", name: "www.example.com", content: HOSTS.netlify, ttl: 1, proxied: true }]);
    expect(fetchMock.calls.find((call) => call.method === "PATCH")?.headers.authorization).toBe("Bearer cf-token-test");

    const after = switched.body.data.group;
    expect(after.activeTargetId).toBe(group.targets[1]?.id);
    expect(after.targets.map((t: { isActive: boolean }) => t.isActive)).toEqual([false, true, false]);
    expect(after.cooldown.active).toBe(true);
    expect(after.cooldown.remainingMs).toBeGreaterThan(29 * 60_000);
    expect(after.cooldown.remainingMs).toBeLessThanOrEqual(30 * 60_000);
    expect(after.lastSwitchedAt).toBe(after.updatedAt);
    expect(after.lastSwitchReason).toBe("usage 85% reached the 85% threshold");
    expect(after.dnsRecord).toMatchObject({ id: "rec-1", status: "managed", content: HOSTS.netlify, proxied: true });

    // Vercel stays the last resort while commercialSafeOnly is on
    expect(after.targets[2]).toMatchObject({ tier: "non_commercial", eligible: false });
    expect(after.targets[2].ineligibleReason).toBe("free tier is not commercial-safe and commercialSafeOnly is on");

    const row = await testEnv.DB
      .prepare("SELECT active_target_id, dns_record_id, dns_status, dns_content, last_switch_reason FROM failover_groups WHERE id = ?")
      .bind(group.id)
      .first<{ active_target_id: string; dns_record_id: string; dns_status: string; dns_content: string; last_switch_reason: string }>();
    expect(row).toEqual({
      active_target_id: group.targets[1]?.id,
      dns_record_id: "rec-1",
      dns_status: "managed",
      dns_content: HOSTS.netlify,
      last_switch_reason: "usage 85% reached the 85% threshold",
    });
    expect((await auditActions()).filter((action) => action.startsWith("failover."))).toEqual(["failover.create", "failover.switch"]);
    const switchEntry = await testEnv.DB.prepare("SELECT detail FROM audit_log WHERE action = 'failover.switch'").first<{ detail: string }>();
    expect(switchEntry?.detail).toBe("www.example.com: my-site.pages.dev → my-site.netlify.app (Netlify) - usage 85% reached the 85% threshold");
  });

  it("skips Vercel while commercialSafeOnly is on and uses it once the setting is off", async () => {
    const group = await createGroup({ failureThreshold: 1 });
    const { pages, vercel } = targetsOf(group);

    // Pages and Netlify are down, Vercel answers but its Hobby plan is not commercial-safe
    mockSweep({ pages: 503, netlify: 503, vercel: 200 });
    const blocked = await check(group.id);
    expect(blocked.body.data.evaluation).toMatchObject({ action: "skipped", trouble: "health check failed 1 times in a row", switchedTo: null });
    expect(blocked.body.data.evaluation.detail).toBe(
      "health check failed 1 times in a row, but there is no healthy eligible alternative (Netlify: health check failed 1 times in a row; Vercel: free tier is not commercial-safe and commercialSafeOnly is on).",
    );
    expect(dnsPatchBodies()).toEqual([]);
    const view = blocked.body.data.group;
    expect(view.targets.map((t: { providerId: string; health: { status: string }; eligible: boolean }) => [t.providerId, t.health.status, t.eligible])).toEqual([
      ["cloudflare_pages", "down", false],
      ["netlify", "down", false],
      ["vercel", "up", false],
    ]);
    expect(view.targets[2]?.ineligibleReason).toBe("free tier is not commercial-safe and commercialSafeOnly is on");
    expect(view.activeTargetId).toBe(pages.id);

    // allow non-commercial hosts: Vercel becomes the failover target
    const updated = await api(`/api/failover/${group.id}`, { method: "PATCH", body: { commercialSafeOnly: false } });
    expect(updated.status).toBe(200);
    expect(updated.body.data.commercialSafeOnly).toBe(false);

    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.vercel)));
    mockSweep({ pages: 503, netlify: 503, vercel: 200 });
    const switched = await check(group.id);
    expect(switched.body.data.evaluation).toMatchObject({ action: "switched", switchedFrom: "Cloudflare Pages", switchedTo: "Vercel" });
    expect(dnsPatchBodies()).toEqual([{ type: "CNAME", name: "www.example.com", content: HOSTS.vercel, ttl: 1, proxied: true }]);
    expect(switched.body.data.group.activeTargetId).toBe(vercel.id);
    expect((await auditActions()).filter((action) => action.startsWith("failover."))).toEqual([
      "failover.create",
      "failover.update",
      "failover.switch",
    ]);
  });

  it("waits out the cooldown before switching again, so a flapping host cannot cause churn", async () => {
    const group = await createGroup({ failureThreshold: 1 });
    const { pages, netlify } = targetsOf(group);

    // switch 1: Pages is over its build quota
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ builds: 425 });
    expect((await check(group.id)).body.data.evaluation.action).toBe("switched");

    // the new host fails at once and Pages has recovered - but the cooldown says no
    // (the zone now serves the switched record, as Cloudflare would)
    const atNetlify = { type: "CNAME", content: HOSTS.netlify };
    mockSweep({ builds: 100, netlify: 503, record: atNetlify });
    const cooled = await check(group.id);
    expect(cooled.body.data.evaluation).toMatchObject({ action: "skipped", trouble: "health check failed 1 times in a row" });
    expect(cooled.body.data.evaluation.detail).toBe("health check failed 1 times in a row, but the cooldown blocks automatic switches for 30 more minutes.");
    expect(dnsPatchBodies()).toHaveLength(1);
    expect(cooled.body.data.group.activeTargetId).toBe(netlify.id);
    expect(cooled.body.data.group.targets[0]?.eligible).toBe(true);

    // 31 minutes after the switch the same situation is acted on
    await testEnv.DB.prepare("UPDATE failover_groups SET last_switched_at = ? WHERE id = ?").bind(minutesAgoIso(31), group.id).run();
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.pages)));
    mockSweep({ builds: 100, netlify: 503, record: atNetlify });
    const recovered = await check(group.id);
    expect(recovered.body.data.evaluation).toMatchObject({ action: "switched", switchedFrom: "Netlify", switchedTo: "Cloudflare Pages" });
    expect(dnsPatchBodies().map((body) => body.content)).toEqual([HOSTS.netlify, HOSTS.pages]);
    expect(recovered.body.data.group.activeTargetId).toBe(pages.id);
    expect(recovered.body.data.group.cooldown.active).toBe(true);
  });

  it("fails over only after the configured number of failed health checks", async () => {
    const group = await createGroup();
    const { netlify } = targetsOf(group);

    // one failed probe is not an outage yet
    mockSweep({ pages: 503 });
    const first = await check(group.id);
    expect(first.body.data.evaluation.action).toBe("none");
    expect(first.body.data.group.targets[0].health).toMatchObject({ status: "up", consecutiveFailures: 1, error: "HTTP 503" });
    expect(first.body.data.group.targets[0]?.ineligibleReason).toBeNull();

    // a successful probe resets the counter
    mockSweep({ pages: 200 });
    const reset = await check(group.id);
    expect(reset.body.data.group.targets[0].health.consecutiveFailures).toBe(0);

    // two in a row (failureThreshold) take the host down and move the record
    mockSweep({ pages: 503 });
    await check(group.id);
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ pages: 503 });
    const outage = await check(group.id);
    expect(outage.body.data.evaluation).toMatchObject({
      action: "switched",
      trouble: "health check failed 2 times in a row",
      switchedFrom: "Cloudflare Pages",
      switchedTo: "Netlify",
    });
    expect(outage.body.data.group.targets[0].health).toMatchObject({ status: "down", consecutiveFailures: 2, error: "HTTP 503" });
    expect(outage.body.data.group.targets[0]?.ineligibleReason).toBe("health check failed 2 times in a row");
    expect(outage.body.data.group.activeTargetId).toBe(netlify.id);
    expect(typeof outage.body.data.group.targets[1].health.latencyMs).toBe("number");
    expect(dnsPatchBodies()).toHaveLength(1);
  });

  it("falls back to the tracked usage when a provider API rejects the token or exposes no bandwidth data", async () => {
    const group = await createGroup({
      targets: [
        { providerId: "cloudflare_pages", priority: 1, cnameTarget: HOSTS.pages, monthlyQuotaBytes: 100 * GB, usedPct: 90, enabled: true },
        { providerId: "netlify", priority: 2, cnameTarget: HOSTS.netlify, connectionId: "netlify-1", monthlyQuotaBytes: 100 * GB, usedPct: 12, enabled: true },
        { providerId: "vercel", priority: 3, cnameTarget: HOSTS.vercel, connectionId: "vercel-1", monthlyQuotaBytes: 100 * GB, usedPct: 5, enabled: true },
      ],
    });
    const { netlify, vercel } = targetsOf(group);

    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ pagesApi: cfError(403, 10000, "Unauthorized to access requested resource"), netlifyToken: 403 });
    const { body } = await check(group.id);

    // Pages: token rejected -> tracked bytes; Netlify: token rejected -> tracked bytes; Vercel: no bandwidth API -> tracked bytes
    const [pagesView, netlifyView, vercelView] = body.data.group.targets;
    expect(pagesView.usage).toMatchObject({ pct: 90, source: "manual", metric: "bytes" });
    expect(pagesView.usage.note).toBe("Cloudflare Pages rejected the API token (HTTP 403); using manual usage. Manual: 90 GB of 100 GB.");
    expect(netlifyView.usage).toMatchObject({ pct: 12, source: "manual" });
    expect(netlifyView.usage.note).toBe("Netlify rejected the access token (HTTP 403); using manual usage. Manual: 12 GB of 100 GB.");
    expect(vercelView.usage).toMatchObject({ pct: 5, source: "manual" });
    expect(vercelView.usage.note).toBe("Vercel does not expose bandwidth usage in its API (token verified); using manual usage. Manual: 5 GB of 100 GB.");
    expect(fetchMock.calls.find((call) => call.url === VERCEL_USER)?.headers.authorization).toBe("Bearer vercel-token");
    expect(fetchMock.calls.find((call) => call.url === NETLIFY_USER)?.headers.authorization).toBe("Bearer netlify-token");

    // the tracked 90 % is over the threshold, so the switcher acts on it
    expect(body.data.evaluation).toMatchObject({ action: "switched", trouble: "usage 90% reached the 85% threshold", switchedTo: "Netlify" });
    expect(body.data.group.activeTargetId).toBe(netlify.id);

    // tracked usage can be corrected by hand
    const corrected = await api(`/api/failover/${group.id}/targets/${vercel.id}`, { method: "PATCH", body: { usedPct: 40 } });
    expect(corrected.status).toBe(200);
    expect(corrected.body.data.targets.find((t: { id: string }) => t.id === vercel.id).usage).toMatchObject({ pct: 40, source: "manual", metric: "bytes" });

    // a percentage needs a quota; Pages has no default bandwidth quota
    const plain = await createGroup();
    const refused = await api(`/api/failover/${plain.id}/targets/${plain.targets[0]?.id}`, { method: "PATCH", body: { usedPct: 40 } });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe("QUOTA_REQUIRED");
  });

  it("treats the live API's HTTP 400 'Authentication failed' answer as a rejected token", async () => {
    const group = await createGroup();
    // what api.cloudflare.com really returns for an invalid or expired token (HTTP 400, code 9106)
    mockSweep({ pagesApi: { status: 400, body: JSON.stringify({ success: false, errors: [{ code: 9106, message: "Authentication failed (status: 400)" }] }) } });
    const { body } = await check(group.id);

    const { pages } = targetsOf(body.data.group);
    // no quota is tracked for this Pages target, so there is no percentage to fall back to
    expect(pages.usage).toMatchObject({ pct: null, source: "none" });
    expect(pages.usage.note).toBe("Cloudflare Pages rejected the API token (HTTP 400, code 9106); using manual usage.");
    // the health probe still ran, and a healthy active host is left alone
    expect(pages.health.status).toBe("up");
    expect(body.data.evaluation).toMatchObject({ action: "none" });
  });

  it("reports a refused DNS read during a manual switch as a clean error, not a 500", async () => {
    const group = await createGroup();
    // usage reads and probes succeed; the DNS record list itself is rate limited by Cloudflare
    mockPagesBuilds(100);
    fetchMock.on("GET", VERCEL_USER, 200);
    fetchMock.on("GET", NETLIFY_USER, 200);
    fetchMock.on("GET", PROBE_URL.pages, 200);
    fetchMock.on("GET", PROBE_URL.netlify, 200);
    fetchMock.on("GET", PROBE_URL.vercel, 200);
    fetchMock.on("GET", DNS_LIST, cfError(429, 10429, "Rate limited. Please wait and consider throttling your request speed"));

    const { status, body } = await api(`/api/failover/${group.id}/switch`, { method: "POST", body: {} });
    expect(status).toBe(502);
    expect(body.code).toBe("CLOUDFLARE_DNS_ERROR");
    expect(body.error).toBe("Could not read the DNS record: Cloudflare rate-limited the request (HTTP 429). Wait a minute and try again.");
    expect(dnsPatchBodies()).toHaveLength(0);
    expect((await api(`/api/failover/${group.id}`)).body.data.lastSwitchedAt).toBeNull();
  });

  it("manual switch: creates a missing record on request and bypasses the cooldown", async () => {
    // the zone has no record for the domain yet
    mockDns(null);
    const created = await api("/api/failover", { body: groupInput() });
    expect(created.status).toBe(201);
    const group = created.body.data;
    const { pages, netlify } = targetsOf(group);
    expect(group.dnsRecord.status).toBe("missing");
    expect(group.activeTargetId).toBeNull();

    // the watchdog never creates records on its own
    mockSweep({ record: null });
    const skipped = await check(group.id);
    expect(skipped.body.data.evaluation).toMatchObject({ action: "skipped", checked: 3 });
    expect(skipped.body.data.evaluation.detail).toMatch(/does not exist in the zone/);

    // neither does a manual switch without createRecordIfMissing
    mockSweep({ record: null });
    const refused = await api(`/api/failover/${group.id}/switch`, { body: {} });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("DNS_RECORD_MISSING");

    // with createRecordIfMissing the record is created as a proxied CNAME at the first eligible host
    fetchMock.on("POST", DNS_CREATE, cfOk({ ...CF_RECORD(HOSTS.pages), id: "rec-new" }));
    mockSweep({ record: null });
    const createdRecord = await api(`/api/failover/${group.id}/switch`, { body: { createRecordIfMissing: true } });
    expect(createdRecord.status).toBe(200);
    const createCall = fetchMock.calls.find((call) => call.method === "POST" && call.url === DNS_CREATE);
    expect(createCall && JSON.parse(createCall.body ?? "{}")).toEqual({ type: "CNAME", name: "www.example.com", content: HOSTS.pages, ttl: 1, proxied: true });
    expect(createdRecord.body.data.switchedTo.id).toBe(pages.id);
    expect(createdRecord.body.data.group.dnsRecord).toMatchObject({ id: "rec-new", status: "managed", content: HOSTS.pages, proxied: true });

    const live = { id: "rec-new", type: "CNAME", content: HOSTS.pages };

    // Pages goes down right after the switch: the automatic switch is held back by the cooldown ...
    mockSweep({ pages: 503, record: live });
    await check(group.id);
    mockSweep({ pages: 503, record: live });
    const held = await check(group.id);
    expect(held.body.data.evaluation.detail).toMatch(/cooldown blocks automatic switches/);
    expect(held.body.data.group.cooldown.active).toBe(true);

    // ... while switching to a named host by hand goes through
    fetchMock.on("PATCH", `${DNS_CREATE}/rec-new`, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ pages: 503, record: live });
    const manual = await api(`/api/failover/${group.id}/switch`, { body: { targetId: netlify.id } });
    expect(manual.status).toBe(200);
    expect(manual.body.data.switchedTo).toMatchObject({ id: netlify.id, isActive: true });
    expect(manual.body.data.group.activeTargetId).toBe(netlify.id);
    expect(manual.body.data.warnings).toEqual([]);
    const patchCall = fetchMock.calls.find((call) => call.method === "PATCH");
    expect(patchCall?.url).toBe(`${DNS_CREATE}/rec-new`);
    expect(JSON.parse(patchCall?.body ?? "{}")).toMatchObject({ type: "CNAME", content: HOSTS.netlify, proxied: true, ttl: 1 });

    // deleting a group stops managing the record; DNS is left as it is
    const list = await api("/api/failover");
    expect(list.body.data.groups).toHaveLength(1);
    const deleted = await api(`/api/failover/${group.id}`, { method: "DELETE" });
    expect(deleted.body.data).toEqual({ id: group.id, deleted: true });
    expect((await api("/api/failover")).body.data.groups).toEqual([]);
    expect((await api(`/api/failover/${group.id}`)).status).toBe(404);
    expect((await auditActions()).filter((action) => action.startsWith("failover."))).toEqual([
      "failover.create",
      "failover.manual_switch",
      "failover.manual_switch",
      "failover.delete",
    ]);
  });

  it("never rewrites a record that is not a CNAME", async () => {
    const aRecord = { id: "rec-a", type: "A", content: "203.0.113.10" };
    mockDns(aRecord);
    const created = await api("/api/failover", { body: groupInput() });
    const group = created.body.data;
    expect(group.dnsRecord).toMatchObject({ id: "rec-a", status: "unmanaged", content: "203.0.113.10", proxied: null });
    expect(group.activeTargetId).toBeNull();

    mockSweep({ record: aRecord });
    const evaluation = await check(group.id);
    expect(evaluation.body.data.evaluation).toMatchObject({ action: "skipped", checked: 3 });
    expect(evaluation.body.data.evaluation.detail).toBe("DNS record www.example.com is a A record; FTD only repoints CNAME records.");

    mockSweep({ record: aRecord });
    const res = await api(`/api/failover/${group.id}/switch`, { body: { createRecordIfMissing: true } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("DNS_RECORD_TYPE_UNSUPPORTED");
    expect(fetchMock.calls.filter((call) => call.method === "PATCH" || call.method === "POST")).toEqual([]);
  });

  it("a watchdog sweep evaluates every group and records the run", async () => {
    const group = await createGroup();
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ builds: 425 });
    const run = await api("/api/watchdog/run", { method: "POST" });
    expect(run.status).toBe(200);
    expect(run.body.data).toMatchObject({ trigger: "manual", status: "ok", providersChecked: 3, rulesTriggered: 1, switches: 1, pings: 0 });
    expect(run.body.data.summary.errors).toEqual([]);
    expect(run.body.data.summary.keepalive).toEqual([]);
    expect(run.body.data.summary.groups).toHaveLength(1);
    expect(run.body.data.summary.groups[0]).toMatchObject({ groupId: group.id, domain: "example.com", action: "switched", switchedTo: "Netlify" });

    const history = await api("/api/watchdog/runs");
    expect(history.body.data.runs).toHaveLength(1);
    expect(history.body.data.runs[0]).toMatchObject({ id: run.body.data.id, trigger: "manual", status: "ok", switches: 1, providersChecked: 3 });
    expect(history.body.data.runs[0].summary.groups[0].switchedFrom).toBe("Cloudflare Pages");
  });

  it("a removed Cloudflare connection drops its shield rows, frees its targets and leaves the group re-pointable", async () => {
    const group = await createGroup();
    // a Pages target that brought its own Cloudflare connection, and an Auto-Shield configuration on the same connection
    await testEnv.DB.prepare("UPDATE failover_targets SET connection_id = 'cf-main' WHERE id = ?").bind(group.targets[0]?.id).run();
    fetchMock.on("GET", `${CF}/zones/${ZONE}`, cfOk({ id: ZONE, name: "example.com", status: "active" }));
    fetchMock.on("GET", `${CF}/zones/${ZONE}/bot_management`, cfOk({ fight_mode: false }));
    fetchMock.on("PUT", `${CF}/zones/${ZONE}/bot_management`, cfOk({ fight_mode: true }));
    const shield = await api("/api/shield/apply", {
      body: { connectionId: "cf-main", zoneId: ZONE, rules: { botFight: true, hotlink: false, rateLimit: false, edgeCache: false } },
    });
    expect(shield.status).toBe(200);

    const removed = await api("/api/connections/cf-main", { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect(removed.body.data).toEqual({ id: "cf-main", deleted: true, shieldZonesRemoved: 1, groupsNeedingConnection: 1 });
    expect(await count("shield_zones")).toBe(0);
    const after = (await api<{ data: FailoverGroupView }>(`/api/failover/${group.id}`)).body.data;
    const { pages, netlify } = targetsOf(after);
    expect(pages.connectionId).toBeNull();
    expect(netlify.connectionId).toBe("netlify-1");
    expect(after.connectionId).toBe("cf-main");
    const entry = await testEnv.DB.prepare("SELECT detail FROM audit_log WHERE action = 'provider.delete'").first<{ detail: string }>();
    expect(entry?.detail).toBe(
      "cloudflare_pages removed; 1 Auto-Shield configuration(s) removed; 1 failover group(s) need a new Cloudflare connection",
    );

    // until the group is re-pointed a check explains the problem and sends nothing to Cloudflare
    fetchMock.reset(); // the three requests of the shield apply above are history; nothing else may follow
    const stuck = await check(group.id);
    expect(stuck.body.data.evaluation).toMatchObject({ action: "error", checked: 0 });
    expect(stuck.body.data.evaluation.detail).toBe("provider connection not found: cf-main");
    expect(fetchMock.calls).toEqual([]);

    // only a stored Cloudflare connection can replace the missing one
    const notCloudflare = await api(`/api/failover/${group.id}`, { method: "PATCH", body: { connectionId: "netlify-1" } });
    expect(notCloudflare.status).toBe(400);
    expect(notCloudflare.body.code).toBe("NOT_A_CLOUDFLARE_CONNECTION");
    const unknown = await api(`/api/failover/${group.id}`, { method: "PATCH", body: { connectionId: "nope" } });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe("CONNECTION_NOT_FOUND");

    await seedConnection("cf-backup", "cloudflare_pages", { account_id: "acct-123", api_token: "cf-token-backup" });
    const moved = await api<{ data: FailoverGroupView }>(`/api/failover/${group.id}`, { method: "PATCH", body: { connectionId: "cf-backup" } });
    expect(moved.status).toBe(200);
    expect(moved.body.data.connectionId).toBe("cf-backup");

    // the group works again, and every Cloudflare request now carries the new connection's token
    fetchMock.on("PATCH", DNS_PATCH, cfOk(CF_RECORD(HOSTS.netlify)));
    mockSweep({ builds: 425 });
    const recovered = await check(group.id);
    expect(recovered.body.data.evaluation.action).toBe("switched");
    const cloudflareCalls = fetchMock.calls.filter((call) => call.url.startsWith(CF));
    expect(cloudflareCalls.length).toBeGreaterThan(0);
    expect(cloudflareCalls.every((call) => call.headers.authorization === "Bearer cf-token-backup")).toBe(true);
  });
});
