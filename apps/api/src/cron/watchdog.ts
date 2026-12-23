import type { WatchdogGroupOutcome, WatchdogRunSummary, WatchdogRunView } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { evaluateGroup, loadGroup, loadGroups } from "../services/dns-switcher.js";
import { pingDueTargets } from "../services/keepalive.js";

/**
 * Watchdog engine. One sweep polls every enabled failover group (usage + health),
 * runs the DNS failover rules and sends the due Supabase keep-alive pings, then
 * records a summary row in `watchdog_runs`. Called by the Cron Trigger (every
 * 15 minutes) and by POST /api/watchdog/run.
 */
export type WatchdogTrigger = "cron" | "manual";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : "unexpected error";
}

export async function runWatchdog(
  env: Env,
  options: { trigger: WatchdogTrigger; groupId?: string; now?: Date } = { trigger: "cron" },
): Promise<WatchdogRunView> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const summary: WatchdogRunSummary = { groups: [], keepalive: [], errors: [] };

  let groups: Awaited<ReturnType<typeof loadGroups>>;
  try {
    groups = options.groupId ? [await loadGroup(env, options.groupId)] : await loadGroups(env, true);
  } catch (err) {
    groups = [];
    summary.errors.push(`failover groups: ${messageOf(err)}`);
  }
  for (const group of groups) {
    const outcome: WatchdogGroupOutcome = {
      groupId: group.id,
      domain: group.domain,
      checked: 0,
      trouble: null,
      action: "error",
      detail: "",
      switchedFrom: null,
      switchedTo: null,
    };
    try {
      summary.groups.push(await evaluateGroup(env, group.id, { now }));
    } catch (err) {
      outcome.detail = messageOf(err);
      summary.groups.push(outcome);
      summary.errors.push(`${group.domain}: ${outcome.detail}`);
    }
  }

  try {
    summary.keepalive = await pingDueTargets(env, now);
  } catch (err) {
    summary.errors.push(`keep-alive: ${messageOf(err)}`);
  }

  const switches = summary.groups.filter((g) => g.action === "switched").length;
  const pings = summary.keepalive.filter((k) => k.action !== "skipped").length;
  const run = {
    ranAt: now.toISOString(),
    trigger: options.trigger,
    status: summary.errors.length ? ("error" as const) : ("ok" as const),
    providersChecked: summary.groups.reduce((sum, g) => sum + g.checked, 0) + pings,
    rulesTriggered: switches,
    switches,
    pings,
    durationMs: Date.now() - started,
    summary,
  };
  const inserted = await env.DB
    .prepare(
      "INSERT INTO watchdog_runs (ran_at, providers_checked, rules_triggered, trigger, status, switches, pings, duration_ms, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(
      run.ranAt,
      run.providersChecked,
      run.rulesTriggered,
      run.trigger,
      run.status,
      run.switches,
      run.pings,
      run.durationMs,
      JSON.stringify(summary),
    )
    .first<{ id: number }>();
  return { id: inserted?.id ?? 0, ...run };
}

type RunRow = {
  id: number;
  ran_at: string;
  trigger: string;
  status: string;
  providers_checked: number;
  rules_triggered: number;
  switches: number;
  pings: number;
  duration_ms: number;
  summary: string | null;
};

const EMPTY_SUMMARY: WatchdogRunSummary = { groups: [], keepalive: [], errors: [] };

function runView(row: RunRow): WatchdogRunView {
  let summary = EMPTY_SUMMARY;
  if (row.summary) {
    try {
      summary = JSON.parse(row.summary) as WatchdogRunSummary;
    } catch {
      summary = { ...EMPTY_SUMMARY, errors: ["run summary could not be parsed"] };
    }
  }
  return {
    id: row.id,
    ranAt: row.ran_at,
    trigger: row.trigger === "manual" ? "manual" : "cron",
    status: row.status === "error" ? "error" : "ok",
    providersChecked: row.providers_checked,
    rulesTriggered: row.rules_triggered,
    switches: row.switches,
    pings: row.pings,
    durationMs: row.duration_ms,
    summary,
  };
}

/** Most recent runs first. */
export async function listRuns(env: Env, limit = 20): Promise<WatchdogRunView[]> {
  const rows = await env.DB
    .prepare(
      "SELECT id, ran_at, trigger, status, providers_checked, rules_triggered, switches, pings, duration_ms, summary FROM watchdog_runs ORDER BY id DESC LIMIT ?",
    )
    .bind(Math.min(Math.max(1, Math.floor(limit)), 100))
    .all<RunRow>();
  return (rows.results ?? []).map(runView);
}
