import { getProviderSpec, type FailoverGroupView, type FailoverProviderId, type FailoverTargetView } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { HttpError } from "../lib/auth.js";
import { newId, nowIso } from "../lib/util.js";
import { createDnsRecord, describeCloudflareError, findDnsRecord, updateDnsRecord, type CfDnsRecord } from "./cloudflare.js";
import { openCloudflareConnection, openConnection } from "./connections.js";
import { probeTarget } from "./health.js";
import { DEFAULT_QUOTA_BYTES, fetchProviderUsage, type UsageOutcome } from "./usage-adapters.js";

/**
 * DNS auto-switcher.
 *
 * A failover group owns one proxied CNAME record in a Cloudflare zone. On every
 * watchdog sweep each target gets a usage reading (provider API when it exposes
 * one, otherwise the manually tracked bytes) and a health probe. When the active
 * host is over its quota threshold or has failed `failureThreshold` probes in a
 * row, the record is repointed to the next healthy, eligible host - unless the
 * cooldown window says the last switch was too recent.
 */

export type GroupRow = {
  id: string;
  domain: string;
  zone_id: string;
  record_name: string;
  connection_id: string;
  proxied: number;
  active_target_id: string | null;
  dns_record_id: string | null;
  dns_status: string;
  dns_content: string | null;
  last_checked_at: string | null;
  threshold_percent: number;
  commercial_safe_only: number;
  cooldown_minutes: number;
  failure_threshold: number;
  enabled: number;
  last_switched_at: string | null;
  last_switch_reason: string | null;
  created_at: string;
  updated_at: string;
};

export type TargetRow = {
  id: string;
  group_id: string;
  provider_id: string;
  label: string | null;
  priority: number;
  cname_target: string;
  health_url: string | null;
  connection_id: string | null;
  project: string | null;
  monthly_quota_bytes: number | null;
  used_bytes: number | null;
  usage_pct: number | null;
  usage_source: string;
  usage_metric: string | null;
  usage_note: string | null;
  usage_updated_at: string | null;
  health_status: string;
  consecutive_failures: number;
  last_latency_ms: number | null;
  last_checked_at: string | null;
  last_error: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
};

const GROUP_COLUMNS =
  "id, domain, zone_id, record_name, connection_id, proxied, active_target_id, dns_record_id, dns_status, dns_content, last_checked_at, threshold_percent, commercial_safe_only, cooldown_minutes, failure_threshold, enabled, last_switched_at, last_switch_reason, created_at, updated_at";
const TARGET_COLUMNS =
  "id, group_id, provider_id, label, priority, cname_target, health_url, connection_id, project, monthly_quota_bytes, used_bytes, usage_pct, usage_source, usage_metric, usage_note, usage_updated_at, health_status, consecutive_failures, last_latency_ms, last_checked_at, last_error, enabled, created_at, updated_at";

export async function audit(env: Env, action: string, detail: string): Promise<void> {
  await env.DB.prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)").bind(action, detail, nowIso()).run();
}

export async function loadGroup(env: Env, id: string): Promise<GroupRow> {
  const row = await env.DB.prepare(`SELECT ${GROUP_COLUMNS} FROM failover_groups WHERE id = ?`).bind(id).first<GroupRow>();
  if (!row) throw new HttpError(404, `failover group not found: ${id}`, "NOT_FOUND");
  return row;
}

export async function loadTargets(env: Env, groupId: string): Promise<TargetRow[]> {
  const rows = await env.DB
    .prepare(`SELECT ${TARGET_COLUMNS} FROM failover_targets WHERE group_id = ? ORDER BY priority ASC, created_at ASC, id ASC`)
    .bind(groupId)
    .all<TargetRow>();
  return rows.results ?? [];
}

export async function loadGroups(env: Env, enabledOnly = false): Promise<GroupRow[]> {
  const rows = await env.DB
    .prepare(`SELECT ${GROUP_COLUMNS} FROM failover_groups ${enabledOnly ? "WHERE enabled = 1" : ""} ORDER BY created_at DESC`)
    .all<GroupRow>();
  return rows.results ?? [];
}

export function targetLabel(target: Pick<TargetRow, "provider_id" | "label">): string {
  return target.label ?? getProviderSpec(target.provider_id as never)?.label ?? target.provider_id;
}

function normalizeHost(value: string): string {
  return value.toLowerCase().replace(/\.$/, "");
}

/** The public URL probed for health: the configured one, or `https://<cname target>`. */
export function healthUrlOf(target: Pick<TargetRow, "cname_target" | "health_url">): string {
  return target.health_url ?? `https://${target.cname_target}`;
}

function quotaBytesOf(target: Pick<TargetRow, "provider_id" | "monthly_quota_bytes">): number | null {
  return target.monthly_quota_bytes ?? DEFAULT_QUOTA_BYTES[target.provider_id as FailoverProviderId] ?? null;
}

/** Usage percentage from the manual bytes, rounded to one decimal; null when it cannot be derived. */
export function manualUsagePct(target: Pick<TargetRow, "provider_id" | "monthly_quota_bytes" | "used_bytes">): number | null {
  const quota = quotaBytesOf(target);
  if (target.used_bytes === null || !quota) return null;
  return Math.round((target.used_bytes / quota) * 1000) / 10;
}

export function targetView(target: TargetRow, group: GroupRow): FailoverTargetView {
  const tier = getProviderSpec(target.provider_id as never)?.tier ?? "commercial_safe";
  const usagePct = target.usage_pct;
  let ineligibleReason: string | null = null;
  if (!target.enabled) ineligibleReason = "target is disabled";
  else if (group.commercial_safe_only === 1 && tier === "non_commercial") {
    ineligibleReason = "free tier is not commercial-safe and commercialSafeOnly is on";
  } else if (target.health_status === "down") {
    ineligibleReason = `health check failed ${target.consecutive_failures} times in a row`;
  } else if (target.health_status === "unknown") {
    ineligibleReason = "not checked yet";
  } else if (usagePct !== null && usagePct >= group.threshold_percent) {
    ineligibleReason = `usage ${usagePct}% reached the ${group.threshold_percent}% threshold`;
  }
  return {
    id: target.id,
    providerId: target.provider_id as FailoverProviderId,
    label: targetLabel(target),
    priority: target.priority,
    cnameTarget: target.cname_target,
    healthUrl: healthUrlOf(target),
    connectionId: target.connection_id,
    project: target.project,
    monthlyQuotaBytes: quotaBytesOf(target),
    usedBytes: target.used_bytes,
    tier,
    enabled: target.enabled === 1,
    eligible: ineligibleReason === null,
    ineligibleReason,
    isActive: group.active_target_id === target.id,
    usage: {
      pct: usagePct,
      source: target.usage_source === "api" || target.usage_source === "manual" ? target.usage_source : "none",
      metric: target.usage_metric,
      updatedAt: target.usage_updated_at,
      note: target.usage_note,
    },
    health: {
      status: target.health_status === "up" || target.health_status === "down" ? target.health_status : "unknown",
      consecutiveFailures: target.consecutive_failures,
      latencyMs: target.last_latency_ms,
      checkedAt: target.last_checked_at,
      error: target.last_error,
    },
  };
}

export function groupView(group: GroupRow, targets: TargetRow[], now = new Date()): FailoverGroupView {
  const lastSwitchedMs = group.last_switched_at ? Date.parse(group.last_switched_at) : NaN;
  const remainingMs = Number.isNaN(lastSwitchedMs)
    ? 0
    : Math.max(0, group.cooldown_minutes * 60_000 - (now.getTime() - lastSwitchedMs));
  const dnsStatus =
    group.dns_status === "managed" || group.dns_status === "unmanaged" || group.dns_status === "missing"
      ? group.dns_status
      : "unknown";
  return {
    id: group.id,
    domain: group.domain,
    zoneId: group.zone_id,
    recordName: group.record_name,
    proxied: group.proxied === 1,
    connectionId: group.connection_id,
    thresholdPercent: group.threshold_percent,
    commercialSafeOnly: group.commercial_safe_only === 1,
    cooldownMinutes: group.cooldown_minutes,
    failureThreshold: group.failure_threshold,
    enabled: group.enabled === 1,
    activeTargetId: group.active_target_id,
    lastSwitchedAt: group.last_switched_at,
    lastSwitchReason: group.last_switch_reason,
    cooldown: { active: remainingMs > 0, remainingMs },
    dnsRecord: {
      id: group.dns_record_id,
      status: dnsStatus,
      content: group.dns_content,
      proxied: dnsStatus === "managed" ? true : null,
    },
    targets: targets.map((target) => targetView(target, group)),
    createdAt: group.created_at,
    updatedAt: group.updated_at,
  };
}

/** Full group with its targets, as the API returns it. */
export async function groupViewById(env: Env, id: string): Promise<FailoverGroupView> {
  const group = await loadGroup(env, id);
  return groupView(group, await loadTargets(env, id));
}

type Observation = {
  usage: { pct: number | null; source: "api" | "manual" | "none"; metric: string | null; note: string | null };
  probe: { ok: boolean; latencyMs: number; error: string | null };
};

/** Reads usage and health for one target and stores the observation on the row. */
async function observeTarget(env: Env, group: GroupRow, target: TargetRow, now: Date): Promise<TargetRow> {
  // Pages targets fall back to the group's Cloudflare connection (same account and token)
  const connectionId = target.connection_id ?? (target.provider_id === "cloudflare_pages" ? group.connection_id : null);
  let outcome: UsageOutcome = { ok: false, reason: "not_exposed", message: "No provider connection on this target; using manual usage." };
  if (connectionId) {
    try {
      const connection = await openConnection(env, connectionId);
      const host = healthUrlOf(target).replace(/^https?:\/\//i, "").split("/")[0] ?? target.cname_target;
      outcome = await fetchProviderUsage(target.provider_id as FailoverProviderId, {
        project: target.project ?? host.split(".")[0] ?? null,
        credentials: connection.credentials,
      }, now);
    } catch (err) {
      const reason =
        err instanceof HttpError && err.status === 404
          ? "No provider connection on this target"
          : err instanceof Error
            ? err.message
            : "provider connection unavailable";
      outcome = { ok: false, reason: "error", message: `${reason}; using manual usage.` };
    }
  }

  const observation: Observation = {
    usage: {
      pct: null,
      source: "none",
      metric: null,
      note: outcome.ok ? outcome.note : outcome.message,
    },
    probe: { ok: false, latencyMs: 0, error: "not probed" },
  };
  if (outcome.ok) {
    observation.usage = { pct: outcome.usedPct, source: "api", metric: outcome.metric, note: outcome.note };
  } else {
    const pct = manualUsagePct(target);
    if (pct !== null) {
      observation.usage = { pct, source: "manual", metric: "bytes", note: `${outcome.message} Manual: ${formatBytes(target.used_bytes ?? 0)} of ${formatBytes(quotaBytesOf(target) ?? 0)}.` };
    }
  }

  const probe = await probeTarget(healthUrlOf(target));
  observation.probe = { ok: probe.ok, latencyMs: probe.latencyMs, error: probe.error };

  const failures = probe.ok ? 0 : target.consecutive_failures + 1;
  const checkedAt = now.toISOString();
  const next: TargetRow = {
    ...target,
    usage_pct: observation.usage.pct,
    usage_source: observation.usage.source,
    usage_metric: observation.usage.metric,
    usage_note: observation.usage.note,
    usage_updated_at: checkedAt,
    health_status: probe.ok ? "up" : failures >= group.failure_threshold ? "down" : "up",
    consecutive_failures: failures,
    last_latency_ms: probe.latencyMs,
    last_checked_at: checkedAt,
    last_error: probe.error,
    updated_at: checkedAt,
  };
  await env.DB
    .prepare(
      "UPDATE failover_targets SET usage_pct = ?, usage_source = ?, usage_metric = ?, usage_note = ?, usage_updated_at = ?, health_status = ?, consecutive_failures = ?, last_latency_ms = ?, last_checked_at = ?, last_error = ?, updated_at = ? WHERE id = ?",
    )
    .bind(
      next.usage_pct,
      next.usage_source,
      next.usage_metric,
      next.usage_note,
      next.usage_updated_at,
      next.health_status,
      next.consecutive_failures,
      next.last_latency_ms,
      next.last_checked_at,
      next.last_error,
      next.updated_at,
      next.id,
    )
    .run();
  return next;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 === 0 ? 0 : 1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${bytes} B`;
}

/** Probes every enabled target of the group in parallel and returns the refreshed rows. */
export async function refreshTargets(env: Env, group: GroupRow, targets: TargetRow[], now = new Date()): Promise<TargetRow[]> {
  return Promise.all(targets.map((target) => (target.enabled === 1 ? observeTarget(env, group, target, now) : target)));
}

function troubleOf(target: TargetRow, group: GroupRow): string | null {
  if (target.usage_pct !== null && target.usage_pct >= group.threshold_percent) {
    return `usage ${target.usage_pct}% reached the ${group.threshold_percent}% threshold`;
  }
  if (target.health_status === "down") {
    return `health check failed ${target.consecutive_failures} times in a row`;
  }
  return null;
}

export type Evaluation = {
  groupId: string;
  domain: string;
  checked: number;
  trouble: string | null;
  action: "none" | "switched" | "skipped" | "error";
  detail: string;
  switchedFrom: string | null;
  switchedTo: string | null;
};

/**
 * Verifies the DNS record, then repoints it if the active host is over its
 * threshold or down. Automatic switches respect the cooldown window; a manual
 * switch (see `manualSwitch`) bypasses it.
 */
export async function evaluateGroup(
  env: Env,
  groupId: string,
  options: { now?: Date } = {},
): Promise<Evaluation> {
  const now = options.now ?? new Date();
  const group = await loadGroup(env, groupId);
  type Patch = Pick<Evaluation, "action" | "detail"> & Partial<Omit<Evaluation, "action" | "detail" | "checked">>;
  const finish = async (checked: number, patch: Patch): Promise<Evaluation> => {
    const ts = now.toISOString();
    await env.DB
      .prepare("UPDATE failover_groups SET active_target_id = ?, dns_record_id = ?, dns_status = ?, dns_content = ?, last_checked_at = ?, updated_at = ? WHERE id = ?")
      .bind(group.active_target_id, group.dns_record_id, group.dns_status, group.dns_content, ts, ts, group.id)
      .run();
    return {
      groupId: group.id,
      domain: group.domain,
      checked,
      trouble: patch.trouble ?? null,
      action: patch.action,
      detail: patch.detail,
      switchedFrom: patch.switchedFrom ?? null,
      switchedTo: patch.switchedTo ?? null,
    };
  };
  if (group.enabled !== 1) return finish(0, { action: "skipped", detail: "Group is disabled." });

  let auth;
  try {
    auth = await openCloudflareConnection(env, group.connection_id);
  } catch (err) {
    return finish(0, { action: "error", detail: err instanceof Error ? err.message : "Cloudflare connection unavailable" });
  }

  const targets = await refreshTargets(env, group, await loadTargets(env, groupId), now);
  const checked = targets.filter((t) => t.enabled === 1).length;

  // 1. what does the record point at right now?
  let record: CfDnsRecord | null;
  try {
    record = await findDnsRecord(auth, group.zone_id, group.record_name);
  } catch (err) {
    group.dns_status = "unknown";
    return finish(checked, { action: "skipped", detail: `Could not read the DNS record: ${describeCloudflareError(err, "DNS")}` });
  }
  if (!record) {
    group.dns_status = "missing";
    group.dns_record_id = null;
    group.dns_content = null;
    return finish(checked, { action: "skipped", detail: `DNS record ${group.record_name} does not exist in the zone. Create it (or use Switch Now with createRecordIfMissing) to let FTD manage it.` });
  }
  if (record.type !== "CNAME") {
    group.dns_status = "unmanaged";
    group.dns_record_id = record.id;
    group.dns_content = record.content;
    return finish(checked, { action: "skipped", detail: `DNS record ${group.record_name} is a ${record.type} record; FTD only repoints CNAME records.` });
  }
  group.dns_record_id = record.id;
  group.dns_content = record.content;
  const pointingAt = targets.find((t) => normalizeHost(t.cname_target) === normalizeHost(record!.content));
  if (!pointingAt) {
    group.dns_status = "unmanaged";
    return finish(checked, { action: "skipped", detail: `DNS record ${group.record_name} points at ${record.content}, which is not a target of this group.` });
  }
  // the record was changed outside FTD: adopt what it points at as the active host
  group.active_target_id = pointingAt.id;
  group.dns_status = "managed";

  // 2. is the active host in trouble?
  const active = targets.find((t) => t.id === group.active_target_id) ?? null;
  if (!active) return finish(checked, { action: "skipped", detail: "No active host; use Switch Now to select one." });
  const trouble = troubleOf(active, group);
  if (!trouble) {
    return finish(checked, {
      action: "none",
      detail: `${targetLabel(active)} is healthy${active.usage_pct !== null ? ` (usage ${active.usage_pct}%)` : ""}; no switch needed.`,
    });
  }

  // 3. pick the next healthy eligible host, honouring the cooldown
  const remainingMs = group.last_switched_at
    ? Math.max(0, group.cooldown_minutes * 60_000 - (now.getTime() - Date.parse(group.last_switched_at)))
    : 0;
  if (remainingMs > 0) {
    return finish(checked, { action: "skipped", trouble, detail: `${trouble}, but the cooldown blocks automatic switches for ${Math.ceil(remainingMs / 60_000)} more minutes.` });
  }
  const candidate = targets.find((t) => t.id !== active.id && targetView(t, group).eligible);
  if (!candidate) {
    const blocked = targets
      .filter((t) => t.id !== active.id)
      .map((t) => `${targetLabel(t)}: ${targetView(t, group).ineligibleReason}`)
      .join("; ");
    return finish(checked, { action: "skipped", trouble, detail: `${trouble}, but there is no healthy eligible alternative (${blocked}).` });
  }
  await switchTo(env, group, candidate, { reason: trouble, manual: false, now, auth, record });
  return finish(checked, { action: "switched", trouble, detail: `${trouble}; switched ${targetLabel(active)} → ${targetLabel(candidate)}.`, switchedFrom: targetLabel(active), switchedTo: targetLabel(candidate) });
}

export type SwitchOptions = {
  reason: string;
  manual: boolean;
  now?: Date;
  createRecordIfMissing?: boolean;
  auth?: Awaited<ReturnType<typeof openCloudflareConnection>>;
  record?: CfDnsRecord | null;
};

/** Repoints the group's CNAME at `target` (proxied, TTL auto) and records the switch. */
export async function switchTo(env: Env, group: GroupRow, target: TargetRow, options: SwitchOptions): Promise<CfDnsRecord> {
  const now = options.now ?? new Date();
  const auth = options.auth ?? (await openCloudflareConnection(env, group.connection_id));
  let record: CfDnsRecord | null;
  if (options.record !== undefined) {
    record = options.record;
  } else {
    // a manual switch reads the record itself: a refused read must become an explained error
    try {
      record = await findDnsRecord(auth, group.zone_id, group.record_name);
    } catch (err) {
      throw new HttpError(502, `Could not read the DNS record: ${describeCloudflareError(err, "DNS")}`, "CLOUDFLARE_DNS_ERROR");
    }
  }
  const previousContent = record?.content ?? null;
  const body = { type: "CNAME" as const, name: group.record_name, content: target.cname_target, ttl: 1 as const, proxied: true as const };
  let updated: CfDnsRecord;
  try {
    if (!record) {
      if (!options.createRecordIfMissing) {
        throw new HttpError(409, `DNS record ${group.record_name} does not exist in the zone; create it or pass createRecordIfMissing: true`, "DNS_RECORD_MISSING");
      }
      updated = await createDnsRecord(auth, group.zone_id, body);
    } else if (record.type !== "CNAME") {
      throw new HttpError(409, `DNS record ${group.record_name} is a ${record.type} record; FTD only repoints CNAME records`, "DNS_RECORD_TYPE_UNSUPPORTED");
    } else {
      updated = await updateDnsRecord(auth, group.zone_id, record.id, body);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, `Cloudflare rejected the DNS change: ${describeCloudflareError(err, "DNS")}`, "CLOUDFLARE_DNS_ERROR");
  }
  const ts = now.toISOString();
  await env.DB
    .prepare(
      "UPDATE failover_groups SET active_target_id = ?, dns_record_id = ?, dns_status = 'managed', dns_content = ?, last_switched_at = ?, last_switch_reason = ?, updated_at = ? WHERE id = ?",
    )
    .bind(target.id, updated.id, target.cname_target, ts, options.reason, ts, group.id)
    .run();
  group.active_target_id = target.id;
  group.dns_record_id = updated.id;
  group.dns_status = "managed";
  group.dns_content = target.cname_target;
  group.last_switched_at = ts;
  group.last_switch_reason = options.reason;
  await audit(
    env,
    options.manual ? "failover.manual_switch" : "failover.switch",
    `${group.record_name}: ${previousContent && normalizeHost(previousContent) !== normalizeHost(target.cname_target) ? `${previousContent} → ` : ""}${target.cname_target} (${targetLabel(target)}) - ${options.reason}`,
  );
  return updated;
}

/** Manual switch: to a given target, or to the next healthy eligible one. Ignores the cooldown. */
export async function manualSwitch(
  env: Env,
  groupId: string,
  input: { targetId?: string; createRecordIfMissing: boolean },
  options: { now?: Date } = {},
): Promise<{ group: FailoverGroupView; switchedTo: FailoverTargetView; warnings: string[] }> {
  const now = options.now ?? new Date();
  const group = await loadGroup(env, groupId);
  const warnings: string[] = [];
  let targets = await refreshTargets(env, group, await loadTargets(env, groupId), now);
  let chosen: TargetRow | undefined;
  if (input.targetId) {
    chosen = targets.find((t) => t.id === input.targetId);
    if (!chosen) throw new HttpError(404, "target is not part of this failover group", "NOT_FOUND");
    if (chosen.enabled !== 1) throw new HttpError(400, "cannot switch to a disabled target", "TARGET_DISABLED");
    const reason = targetView(chosen, group).ineligibleReason;
    if (reason) warnings.push(`Switching anyway, but ${targetLabel(chosen)} is not eligible: ${reason}.`);
  } else {
    chosen = targets.find((t) => t.id !== group.active_target_id && targetView(t, group).eligible);
    if (!chosen) throw new HttpError(409, "no healthy eligible target to switch to", "NO_ELIGIBLE_TARGET");
  }
  await switchTo(env, group, chosen, { reason: "manual switch", manual: true, now, createRecordIfMissing: input.createRecordIfMissing });
  targets = await loadTargets(env, groupId);
  return { group: groupView(group, targets, now), switchedTo: targetView(chosen, group), warnings };
}

/** Creates a group with its targets and works out which target the record currently points at. */
export async function createGroup(
  env: Env,
  input: {
    domain: string;
    zoneId: string;
    recordName: string;
    connectionId: string;
    thresholdPercent: number;
    commercialSafeOnly: boolean;
    cooldownMinutes: number;
    failureThreshold: number;
    targets: Array<{
      providerId: FailoverProviderId;
      label?: string | undefined;
      priority: number;
      cnameTarget: string;
      healthUrl?: string | undefined;
      connectionId?: string | undefined;
      project?: string | undefined;
      monthlyQuotaBytes?: number | undefined;
      usedBytes?: number | undefined;
      usedPct?: number | undefined;
      enabled: boolean;
    }>;
  },
): Promise<FailoverGroupView> {
  const priorities = new Set(input.targets.map((t) => t.priority));
  if (priorities.size !== input.targets.length) throw new HttpError(400, "target priorities must be unique", "DUPLICATE_PRIORITY");
  const auth = await openCloudflareConnection(env, input.connectionId); // validates the Cloudflare connection up front
  const now = nowIso();
  const groupId = newId();
  await env.DB
    .prepare(
      "INSERT INTO failover_groups (id, domain, zone_id, record_name, connection_id, proxied, active_target_id, dns_record_id, dns_status, dns_content, last_checked_at, threshold_percent, commercial_safe_only, cooldown_minutes, failure_threshold, enabled, last_switched_at, last_switch_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(groupId, input.domain, input.zoneId, input.recordName, input.connectionId, 1, null, null, "unknown", null, null, input.thresholdPercent, input.commercialSafeOnly ? 1 : 0, input.cooldownMinutes, input.failureThreshold, 1, null, null, now, now)
    .run();
  for (const target of input.targets) {
    let usedBytes = target.usedBytes ?? null;
    if (usedBytes === null && target.usedPct !== undefined) {
      const quota = target.monthlyQuotaBytes ?? DEFAULT_QUOTA_BYTES[target.providerId];
      if (!quota) {
        throw new HttpError(400, `usedPct needs monthlyQuotaBytes for ${target.providerId} (it has no default bandwidth quota)`, "QUOTA_REQUIRED");
      }
      usedBytes = Math.round((target.usedPct / 100) * quota);
    }
    await env.DB
      .prepare(
        "INSERT INTO failover_targets (id, group_id, provider_id, label, priority, cname_target, health_url, connection_id, project, monthly_quota_bytes, used_bytes, usage_pct, usage_source, usage_metric, usage_note, usage_updated_at, health_status, consecutive_failures, last_latency_ms, last_checked_at, last_error, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        newId(),
        groupId,
        target.providerId,
        target.label ?? null,
        target.priority,
        target.cnameTarget,
        target.healthUrl ?? null,
        target.connectionId ?? null,
        target.project ?? null,
        target.monthlyQuotaBytes ?? null,
        usedBytes,
        usedBytes !== null ? manualUsagePct({ provider_id: target.providerId, monthly_quota_bytes: target.monthlyQuotaBytes ?? null, used_bytes: usedBytes }) : null,
        usedBytes !== null ? "manual" : "none",
        usedBytes !== null ? "bytes" : null,
        null,
        usedBytes !== null ? now : null,
        "unknown",
        0,
        null,
        null,
        null,
        target.enabled ? 1 : 0,
        now,
        now,
      )
      .run();
  }
  const group = await loadGroup(env, groupId);
  // best effort: find out what the record points at right now, so the panel shows a real active host
  try {
    const record = await findDnsRecord(auth, input.zoneId, input.recordName);
    if (!record) {
      group.dns_status = "missing";
    } else if (record.type !== "CNAME") {
      group.dns_status = "unmanaged";
      group.dns_record_id = record.id;
      group.dns_content = record.content;
    } else {
      const targets = await loadTargets(env, groupId);
      const active = targets.find((t) => normalizeHost(t.cname_target) === normalizeHost(record.content));
      group.dns_record_id = record.id;
      group.dns_content = record.content;
      group.dns_status = active ? "managed" : "unmanaged";
      group.active_target_id = active?.id ?? null;
    }
    await env.DB
      .prepare("UPDATE failover_groups SET active_target_id = ?, dns_record_id = ?, dns_status = ?, dns_content = ?, updated_at = ? WHERE id = ?")
      .bind(group.active_target_id, group.dns_record_id, group.dns_status, group.dns_content, nowIso(), groupId)
      .run();
  } catch {
    group.dns_status = "unknown"; // the watchdog will retry on its next sweep
  }
  await audit(env, "failover.create", `${input.recordName}: group with ${input.targets.length} targets (threshold ${input.thresholdPercent}%, cooldown ${input.cooldownMinutes} min)`);
  return groupView(group, await loadTargets(env, groupId));
}
