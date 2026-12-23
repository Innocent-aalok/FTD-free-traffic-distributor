import type {
  ShieldApplyInput,
  ShieldApplyResult,
  ShieldPlanStep,
  ShieldRuleId,
  ShieldRuleResult,
  ShieldRuleState,
} from "@ftd/shared";
import {
  CF_API_BASE,
  CloudflareApiError,
  appendPhaseRule,
  describeCloudflareError,
  getBotManagement,
  getPhaseEntrypoint,
  getZone,
  getZoneSetting,
  patchZoneSetting,
  replacePhaseEntrypoint,
  setBotFightMode,
  updatePhaseRule,
  type CfAuth,
  type CfRule,
} from "./cloudflare.js";

/**
 * Auto-Shield engine.
 *
 * Applies four zero-cost protections to a Cloudflare zone using the user's own
 * API token: Bot Fight Mode, Hotlink Protection, a Free-plan rate limiting rule
 * (blocks scraper bursts) and an edge cache rule (public GET routes).
 *
 * `planShield` only reads from Cloudflare and returns the exact requests that
 * `applyShield` would send, which is what a dry run returns. Rules FTD created
 * are found again by their description prefix, so a second apply updates the
 * existing rule instead of adding a second one (the Free plan allows one).
 */

export const SHIELD_RULE_LABELS: Record<ShieldRuleId, string> = {
  bot_fight: "Bot Fight Mode",
  hotlink: "Hotlink Protection",
  rate_limit: "Rate Limiting Rule",
  edge_cache: "Edge Cache Rule",
};

export const SHIELD_RULE_DESCRIPTIONS: Record<ShieldRuleId, string> = {
  bot_fight: "Blocks known automated bots and scrapers at the edge before they reach your origin.",
  hotlink: "Stops other sites from embedding your images and files, protecting free bandwidth.",
  rate_limit: "Blocks a visitor IP that sends more requests than allowed per 10 seconds to the protected path.",
  edge_cache: "Serves public GET responses from Cloudflare's edge instead of your host, saving free-tier bandwidth.",
};

/** Cloudflare token permission each rule needs (zone level). */
export const SHIELD_RULE_PERMISSIONS: Record<ShieldRuleId, string> = {
  bot_fight: "Bot Management",
  hotlink: "Zone Settings",
  rate_limit: "Rate Limiting",
  edge_cache: "Cache Rules",
};

export const RULE_DESCRIPTION_PREFIX = "FTD Auto-Shield";
export const RATE_LIMIT_PHASE = "http_ratelimit";
export const CACHE_PHASE = "http_request_cache_settings";
export const HOTLINK_SETTING_ID = "hotlink_protection";

/**
 * Free-plan limits from the Cloudflare rate limiting availability table: the rule
 * expression may only use the request path, the counting characteristic is the
 * visitor IP only, and both the period and the mitigation timeout are 10 seconds.
 *
 * `cf.colo.id` is deliberately NOT listed in `characteristics`: Cloudflare's
 * parameters reference marks it "N/A (implicitly included)" - every rate counter
 * is always scoped per data center, colo ids "may change without warning", and
 * the Free plan allows the IP characteristic only. Verified 2026-12 against
 * developers.cloudflare.com/waf/rate-limiting-rules/parameters/.
 */
export function rateLimitRule(input: ShieldApplyInput): CfRule {
  return {
    action: "block",
    description: `${RULE_DESCRIPTION_PREFIX}: rate limit ${input.rateLimitPathPrefix}`,
    enabled: true,
    expression: `starts_with(http.request.uri.path, "${input.rateLimitPathPrefix}")`,
    ratelimit: {
      characteristics: ["ip.src"],
      period: 10,
      requests_per_period: input.rateLimitRequestsPerPeriod,
      mitigation_timeout: 10,
    },
  };
}

/**
 * Cloudflare only caches GET responses, so the cache rule needs no method
 * condition. `respect_origin` keeps the host's cache headers in charge and uses
 * `default` only when the host sends none.
 */
export function cacheRule(input: ShieldApplyInput): CfRule {
  return {
    action: "set_cache_settings",
    description: `${RULE_DESCRIPTION_PREFIX}: edge cache ${input.cachePathPrefix}`,
    enabled: true,
    expression: `starts_with(http.request.uri.path, "${input.cachePathPrefix}")`,
    action_parameters: {
      cache: true,
      edge_ttl: { mode: "respect_origin", default: input.cacheTtlSeconds },
    },
  };
}

/** Key-order-insensitive JSON, so a rule echoed back with reordered keys still counts as unchanged. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameRule(a: CfRule, b: CfRule): boolean {
  return (
    a.action === b.action &&
    a.expression === b.expression &&
    a.enabled === b.enabled &&
    stableJson(a.ratelimit ?? null) === stableJson(b.ratelimit ?? null) &&
    stableJson(a.action_parameters ?? null) === stableJson(b.action_parameters ?? null)
  );
}

type PreparedAction =
  | { kind: "bot_fight"; zoneId: string }
  | { kind: "zone_setting"; zoneId: string; settingId: string; value: string }
  | { kind: "create_entrypoint"; zoneId: string; phase: string; rule: CfRule }
  | { kind: "append_rule"; zoneId: string; rulesetId: string; rule: CfRule }
  | { kind: "update_rule"; zoneId: string; rulesetId: string; ruleId: string; rule: CfRule };

type PlannedStep = {
  step: ShieldPlanStep;
  action: PreparedAction | null;
  /** set when the current state could not be read: nothing is sent for this rule */
  blocked: string | null;
};

export type PlannedShield = {
  zoneName: string | null;
  steps: PlannedStep[];
  warnings: string[];
};

const ORDER: ShieldRuleId[] = ["bot_fight", "hotlink", "rate_limit", "edge_cache"];

/** rule id -> the camelCase key of `ShieldRuleSelection` that switches it on or off */
const SELECTION_KEY: Record<ShieldRuleId, keyof ShieldApplyInput["rules"]> = {
  bot_fight: "botFight",
  hotlink: "hotlink",
  rate_limit: "rateLimit",
  edge_cache: "edgeCache",
};

function describeAction(action: PreparedAction): NonNullable<ShieldPlanStep["request"]> {
  switch (action.kind) {
    case "bot_fight":
      return {
        method: "PUT",
        url: `${CF_API_BASE}/zones/${action.zoneId}/bot_management`,
        body: { fight_mode: true },
      };
    case "zone_setting":
      return {
        method: "PATCH",
        url: `${CF_API_BASE}/zones/${action.zoneId}/settings/${action.settingId}`,
        body: { value: action.value },
      };
    case "create_entrypoint":
      return {
        method: "PUT",
        url: `${CF_API_BASE}/zones/${action.zoneId}/rulesets/phases/${action.phase}/entrypoint`,
        body: { rules: [action.rule] },
      };
    case "append_rule":
      return {
        method: "POST",
        url: `${CF_API_BASE}/zones/${action.zoneId}/rulesets/${action.rulesetId}/rules`,
        body: action.rule,
      };
    case "update_rule":
      return {
        method: "PATCH",
        url: `${CF_API_BASE}/zones/${action.zoneId}/rulesets/${action.rulesetId}/rules/${action.ruleId}`,
        body: action.rule,
      };
  }
}

async function executeAction(auth: CfAuth, action: PreparedAction): Promise<unknown> {
  switch (action.kind) {
    case "bot_fight":
      return setBotFightMode(auth, action.zoneId, true);
    case "zone_setting":
      return patchZoneSetting(auth, action.zoneId, action.settingId, action.value);
    case "create_entrypoint":
      return replacePhaseEntrypoint(auth, action.zoneId, action.phase, [action.rule]);
    case "append_rule":
      return appendPhaseRule(auth, action.zoneId, action.rulesetId, action.rule);
    case "update_rule":
      return updatePhaseRule(auth, action.zoneId, action.rulesetId, action.ruleId, action.rule);
  }
}

function planned(rule: ShieldRuleId, change: ShieldPlanStep["change"], action: PreparedAction | null): PlannedStep {
  return {
    step: { rule, label: SHIELD_RULE_LABELS[rule], change, request: action ? describeAction(action) : null },
    action,
    blocked: null,
  };
}

function blockedStep(rule: ShieldRuleId, message: string): PlannedStep {
  return {
    step: { rule, label: SHIELD_RULE_LABELS[rule], change: "blocked", request: null },
    action: null,
    blocked: message,
  };
}

async function planRule(auth: CfAuth, input: ShieldApplyInput, rule: ShieldRuleId, warnings: string[]): Promise<PlannedStep> {
  const zoneId = input.zoneId;
  const label = SHIELD_RULE_LABELS[rule];
  const unreadable = (err: unknown) =>
    `Could not read the current ${label} state from Cloudflare (${describeCloudflareError(err, SHIELD_RULE_PERMISSIONS[rule])}). Nothing was changed for this rule.`;

  switch (rule) {
    case "bot_fight": {
      const action: PreparedAction = { kind: "bot_fight", zoneId };
      try {
        const current = await getBotManagement(auth, zoneId);
        return current.fight_mode === true ? planned(rule, "noop", null) : planned(rule, "update", action);
      } catch (err) {
        warnings.push(unreadable(err));
        return blockedStep(rule, unreadable(err));
      }
    }
    case "hotlink": {
      const action: PreparedAction = { kind: "zone_setting", zoneId, settingId: HOTLINK_SETTING_ID, value: "on" };
      try {
        const current = await getZoneSetting(auth, zoneId, HOTLINK_SETTING_ID);
        return current.value === "on" ? planned(rule, "noop", null) : planned(rule, "update", action);
      } catch (err) {
        warnings.push(unreadable(err));
        return blockedStep(rule, unreadable(err));
      }
    }
    case "rate_limit":
    case "edge_cache": {
      const phase = rule === "rate_limit" ? RATE_LIMIT_PHASE : CACHE_PHASE;
      const desired = rule === "rate_limit" ? rateLimitRule(input) : cacheRule(input);
      try {
        const entrypoint = await getPhaseEntrypoint(auth, zoneId, phase);
        const existing = (entrypoint?.rules ?? []).find((r) => (r.description ?? "").startsWith(RULE_DESCRIPTION_PREFIX));
        if (existing?.id && entrypoint) {
          if (sameRule(existing, desired)) return planned(rule, "noop", null);
          return planned(rule, "update", {
            kind: "update_rule",
            zoneId,
            rulesetId: entrypoint.id,
            ruleId: existing.id,
            rule: desired,
          });
        }
        if (!entrypoint) return planned(rule, "create", { kind: "create_entrypoint", zoneId, phase, rule: desired });
        return planned(rule, "create", { kind: "append_rule", zoneId, rulesetId: entrypoint.id, rule: desired });
      } catch (err) {
        warnings.push(unreadable(err));
        return blockedStep(rule, unreadable(err));
      }
    }
  }
}

/** Reads the zone and decides, per selected rule, which Cloudflare request (if any) is needed. */
export async function planShield(auth: CfAuth, input: ShieldApplyInput): Promise<PlannedShield> {
  const warnings: string[] = [];
  const steps: PlannedStep[] = [];
  let zoneName: string | null = null;
  try {
    zoneName = (await getZone(auth, input.zoneId)).name;
  } catch (err) {
    warnings.push(`Could not read the zone (${describeCloudflareError(err, "Zone Read")}).`);
  }
  for (const rule of ORDER) {
    if (!input.rules[SELECTION_KEY[rule]]) continue;
    steps.push(await planRule(auth, input, rule, warnings));
  }
  return { zoneName, steps, warnings };
}

function appliedDetail(action: PreparedAction): string {
  const rule = "rule" in action ? action.rule : null;
  switch (action.kind) {
    case "bot_fight":
      return "Bot Fight Mode turned on.";
    case "zone_setting":
      return "Hotlink Protection turned on.";
    case "create_entrypoint":
    case "append_rule":
    case "update_rule":
      if (rule?.ratelimit) {
        return `Rate limiting rule active: more than ${String(rule.ratelimit.requests_per_period)} requests in 10 s from one IP to the protected path are blocked for 10 s.`;
      }
      return "Edge cache rule active: responses for the protected path are cached at the edge.";
  }
}

/** Applies the selected rules. Every rule is independent: one failing does not stop the others. */
export async function applyShield(auth: CfAuth, input: ShieldApplyInput): Promise<ShieldApplyResult> {
  const plannedShield = await planShield(auth, input);
  if (input.dryRun) {
    return {
      dryRun: true,
      zoneId: input.zoneId,
      zoneName: plannedShield.zoneName,
      plan: plannedShield.steps.map((s) => s.step),
      results: [],
      warnings: plannedShield.warnings,
    };
  }
  const results: ShieldRuleResult[] = [];
  for (const { step, action, blocked } of plannedShield.steps) {
    if (blocked) {
      results.push({ rule: step.rule, label: step.label, status: "error", detail: blocked, cfCode: null });
      continue;
    }
    if (!action) {
      results.push({
        rule: step.rule,
        label: step.label,
        status: "already_active",
        detail: `${step.label} was already active; nothing changed.`,
        cfCode: null,
      });
      continue;
    }
    try {
      await executeAction(auth, action);
      results.push({ rule: step.rule, label: step.label, status: "applied", detail: appliedDetail(action), cfCode: null });
    } catch (err) {
      results.push({
        rule: step.rule,
        label: step.label,
        status: "error",
        detail: describeCloudflareError(err, SHIELD_RULE_PERMISSIONS[step.rule as ShieldRuleId]),
        cfCode: err instanceof CloudflareApiError ? err.cfCode : null,
      });
    }
  }
  for (const rule of ORDER) {
    if (input.rules[SELECTION_KEY[rule]]) continue;
    results.push({ rule, label: SHIELD_RULE_LABELS[rule], status: "skipped", detail: "Not selected for this apply.", cfCode: null });
  }
  return {
    dryRun: false,
    zoneId: input.zoneId,
    zoneName: plannedShield.zoneName,
    plan: plannedShield.steps.map((s) => s.step),
    results,
    warnings: plannedShield.warnings,
  };
}

/** Live state of the four protections on a zone (all reads, no writes). */
export async function readShieldStatus(auth: CfAuth, zoneId: string): Promise<{ zoneName: string | null; rules: ShieldRuleState[] }> {
  let zoneName: string | null = null;
  try {
    zoneName = (await getZone(auth, zoneId)).name;
  } catch {
    zoneName = null;
  }
  const rules: ShieldRuleState[] = [];
  const push = (rule: ShieldRuleId, state: ShieldRuleState["state"], detail: string) =>
    rules.push({ rule, label: SHIELD_RULE_LABELS[rule], state, detail });

  try {
    const bot = await getBotManagement(auth, zoneId);
    push("bot_fight", bot.fight_mode === true ? "on" : "off", bot.fight_mode === true ? "Bot Fight Mode is on." : "Bot Fight Mode is off.");
  } catch (err) {
    push("bot_fight", "unknown", describeCloudflareError(err, SHIELD_RULE_PERMISSIONS.bot_fight));
  }
  try {
    const hotlink = await getZoneSetting(auth, zoneId, HOTLINK_SETTING_ID);
    push("hotlink", hotlink.value === "on" ? "on" : "off", hotlink.value === "on" ? "Hotlink Protection is on." : "Hotlink Protection is off.");
  } catch (err) {
    push("hotlink", "unknown", describeCloudflareError(err, SHIELD_RULE_PERMISSIONS.hotlink));
  }
  for (const rule of ["rate_limit", "edge_cache"] as const) {
    const phase = rule === "rate_limit" ? RATE_LIMIT_PHASE : CACHE_PHASE;
    try {
      const entrypoint = await getPhaseEntrypoint(auth, zoneId, phase);
      const existing = (entrypoint?.rules ?? []).find((r) => (r.description ?? "").startsWith(RULE_DESCRIPTION_PREFIX));
      if (!existing) {
        push(rule, "off", "No FTD Auto-Shield rule exists for this zone.");
      } else {
        const limit = existing.ratelimit?.requests_per_period;
        push(rule, "on", typeof limit === "number" ? `Active: ${existing.description ?? "FTD rule"} (${limit} requests / 10 s per IP).` : `Active: ${existing.description ?? "FTD rule"}.`);
      }
    } catch (err) {
      push(rule, "unknown", describeCloudflareError(err, SHIELD_RULE_PERMISSIONS[rule]));
    }
  }
  return { zoneName, rules };
}
