import {
  CreateFailoverGroupInputSchema,
  ManualSwitchInputSchema,
  UpdateFailoverGroupInputSchema,
  UpdateFailoverTargetInputSchema,
  type FailoverGroupView,
} from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { HttpError, requireAdmin } from "../lib/auth.js";
import { nowIso, parseOrThrow, reqParam } from "../lib/util.js";
import { openCloudflareConnection } from "../services/connections.js";
import {
  audit,
  createGroup,
  evaluateGroup,
  groupView,
  groupViewById,
  loadGroup,
  loadGroups,
  loadTargets,
  manualSwitch,
  manualUsagePct,
} from "../services/dns-switcher.js";

/**
 * DNS failover routes: groups of ordered hosting targets behind one proxied
 * CNAME record. The watchdog evaluates them every 15 minutes; the switch
 * endpoint does it on demand.
 */
const failover = new Hono<{ Bindings: Env }>();

/** GET /api/failover - all groups with targets, usage and health. */
failover.get("/", requireAdmin, async (c) => {
  const groups = await loadGroups(c.env);
  const views: FailoverGroupView[] = [];
  for (const group of groups) {
    views.push(groupView(group, await loadTargets(c.env, group.id)));
  }
  return c.json({ ok: true, data: { groups: views } });
});

/** POST /api/failover - create a group; the active host is read from the live DNS record. */
failover.post("/", requireAdmin, async (c) => {
  const input = parseOrThrow(CreateFailoverGroupInputSchema, await c.req.json().catch(() => null));
  const group = await createGroup(c.env, input);
  return c.json({ ok: true, data: group }, 201);
});

/** GET /api/failover/:id */
failover.get("/:id", requireAdmin, async (c) => c.json({ ok: true, data: await groupViewById(c.env, reqParam(c, "id")) }));

/** POST /api/failover/:id/check - poll usage + health now and run the failover rules once. */
failover.post("/:id/check", requireAdmin, async (c) => {
  const evaluation = await evaluateGroup(c.env, reqParam(c, "id"));
  return c.json({ ok: true, data: { evaluation, group: await groupViewById(c.env, reqParam(c, "id")) } });
});

/** POST /api/failover/:id/switch - manual switch, bypassing the cooldown. */
failover.post("/:id/switch", requireAdmin, async (c) => {
  const input = parseOrThrow(ManualSwitchInputSchema, (await c.req.json().catch(() => null)) ?? {});
  const result = await manualSwitch(c.env, reqParam(c, "id"), input);
  return c.json({ ok: true, data: result });
});

/** PATCH /api/failover/:id - threshold, commercialSafeOnly, cooldown, failureThreshold, enabled, connectionId. */
failover.patch("/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  await loadGroup(c.env, id);
  const input = parseOrThrow(UpdateFailoverGroupInputSchema, await c.req.json().catch(() => null));
  // the group is never re-pointed at a connection that cannot be opened
  if (input.connectionId !== undefined) await openCloudflareConnection(c.env, input.connectionId);
  const sets: string[] = [];
  const values: unknown[] = [];
  const columns: Record<string, string> = {
    thresholdPercent: "threshold_percent",
    commercialSafeOnly: "commercial_safe_only",
    cooldownMinutes: "cooldown_minutes",
    failureThreshold: "failure_threshold",
    enabled: "enabled",
    connectionId: "connection_id",
  };
  for (const [key, column] of Object.entries(columns)) {
    const value = input[key as keyof typeof input];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  if (!sets.length) throw new HttpError(400, "no recognised fields to update", "BAD_REQUEST");
  sets.push("updated_at = ?");
  values.push(nowIso(), id);
  await c.env.DB.prepare(`UPDATE failover_groups SET ${sets.join(", ")} WHERE id = ?`).bind(...values).run();
  await audit(c.env, "failover.update", `${(await loadGroup(c.env, id)).record_name}: ${Object.keys(input).join(", ")}`);
  return c.json({ ok: true, data: await groupViewById(c.env, id) });
});

/** PATCH /api/failover/:id/targets/:targetId - target settings and manual usage. */
failover.patch("/:id/targets/:targetId", requireAdmin, async (c) => {
  const groupId = reqParam(c, "id");
  const group = await loadGroup(c.env, groupId);
  const targetId = reqParam(c, "targetId");
  const target = (await loadTargets(c.env, groupId)).find((t) => t.id === targetId);
  if (!target) throw new HttpError(404, "target is not part of this failover group", "NOT_FOUND");
  const input = parseOrThrow(UpdateFailoverTargetInputSchema, await c.req.json().catch(() => null));
  const sets: string[] = [];
  const values: unknown[] = [];
  const columns: Record<string, string> = {
    label: "label",
    priority: "priority",
    healthUrl: "health_url",
    connectionId: "connection_id",
    project: "project",
    monthlyQuotaBytes: "monthly_quota_bytes",
    enabled: "enabled",
  };
  for (const [key, column] of Object.entries(columns)) {
    const value = input[key as keyof typeof input];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
  }
  let usedBytes = target.used_bytes;
  if (input.usedBytes !== undefined) usedBytes = input.usedBytes;
  if (input.usedPct !== undefined) {
    const quota = input.monthlyQuotaBytes ?? target.monthly_quota_bytes;
    if (!quota) {
      throw new HttpError(400, "usedPct needs monthlyQuotaBytes: this provider has no default bandwidth quota", "QUOTA_REQUIRED");
    }
    usedBytes = Math.round((input.usedPct / 100) * quota);
  }
  if (input.usedBytes !== undefined || input.usedPct !== undefined || input.monthlyQuotaBytes !== undefined) {
    const pct = manualUsagePct({
      provider_id: target.provider_id,
      monthly_quota_bytes: input.monthlyQuotaBytes ?? target.monthly_quota_bytes,
      used_bytes: usedBytes,
    });
    sets.push("used_bytes = ?", "usage_pct = ?", "usage_source = ?", "usage_metric = ?", "usage_updated_at = ?");
    values.push(usedBytes, pct, pct === null ? "none" : "manual", pct === null ? null : "bytes", nowIso());
  }
  if (!sets.length) throw new HttpError(400, "no recognised fields to update", "BAD_REQUEST");
  sets.push("updated_at = ?");
  values.push(nowIso(), targetId);
  await c.env.DB.prepare(`UPDATE failover_targets SET ${sets.join(", ")} WHERE id = ?`).bind(...values).run();
  await audit(c.env, "failover.target_update", `${group.record_name}: ${target.cname_target} - ${Object.keys(input).join(", ")}`);
  return c.json({ ok: true, data: await groupViewById(c.env, groupId) });
});

/** DELETE /api/failover/:id - stops managing the record; DNS is left as it is. */
failover.delete("/:id", requireAdmin, async (c) => {
  const id = reqParam(c, "id");
  const group = await loadGroup(c.env, id);
  await c.env.DB.prepare("DELETE FROM failover_targets WHERE group_id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM failover_groups WHERE id = ?").bind(id).run();
  await audit(c.env, "failover.delete", `${group.record_name}: group removed (DNS record left untouched)`);
  return c.json({ ok: true, data: { id, deleted: true } });
});

export default failover;
