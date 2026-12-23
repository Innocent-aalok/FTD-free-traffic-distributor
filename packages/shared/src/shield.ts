import { z } from "zod";

/**
 * Auto-Shield contracts.
 *
 * Auto-Shield applies four zero-cost Cloudflare protections to one zone with the
 * user's own (encrypted) API token. Every request body sent to Cloudflare is built
 * from these inputs, so a `dryRun` can show the exact payloads before anything
 * is changed on the zone.
 */

export const SHIELD_RULE_IDS = ["bot_fight", "hotlink", "rate_limit", "edge_cache"] as const;

export type ShieldRuleId = (typeof SHIELD_RULE_IDS)[number];

/** Which protections to apply. All four default to on. */
export const ShieldRuleSelectionSchema = z
  .object({
    botFight: z.boolean().default(true),
    hotlink: z.boolean().default(true),
    rateLimit: z.boolean().default(true),
    edgeCache: z.boolean().default(true),
  })
  .prefault({});

export type ShieldRuleSelection = z.infer<typeof ShieldRuleSelectionSchema>;

const pathPrefix = z.string().trim().startsWith("/").max(128);

/** POST /api/shield/apply */
export const ShieldApplyInputSchema = z.object({
  /** stored Cloudflare connection (account_id + API token), sealed with AES-256-GCM */
  connectionId: z.string().min(1).max(64),
  zoneId: z.string().trim().min(1).max(64),
  rules: ShieldRuleSelectionSchema,
  /** requests under this path prefix are rate limited (Free plan: one rule, 10 s period) */
  rateLimitPathPrefix: pathPrefix.default("/api"),
  /** requests per 10 seconds per visitor IP before the rule blocks */
  rateLimitRequestsPerPeriod: z.number().int().min(1).max(10000).default(50),
  /** GET requests under this path prefix are cached at the edge */
  cachePathPrefix: pathPrefix.default("/api"),
  /** edge TTL used when the origin sends no cache headers */
  cacheTtlSeconds: z.number().int().min(60).max(31536000).default(300),
  /** preview the exact Cloudflare requests without sending them */
  dryRun: z.boolean().default(false),
});

export type ShieldApplyInput = z.infer<typeof ShieldApplyInputSchema>;

/** One Cloudflare request Auto-Shield would send (or send) for a rule. */
export const ShieldPlanStepSchema = z.object({
  rule: z.string(),
  label: z.string(),
  /**
   * what applying will do: create the object/rule, update an existing one, nothing
   * (already active), or `blocked` when the current state could not be read
   * (token scope) and no request will be sent
   */
  change: z.enum(["create", "update", "noop", "blocked"]),
  request: z
    .object({
      method: z.string(),
      url: z.string(),
      body: z.unknown().optional(),
    })
    .nullable(),
});

export type ShieldPlanStep = z.infer<typeof ShieldPlanStepSchema>;

export const ShieldRuleResultSchema = z.object({
  rule: z.string(),
  label: z.string(),
  status: z.enum(["applied", "already_active", "skipped", "error"]),
  detail: z.string(),
  /** Cloudflare error code when the API rejected the request */
  cfCode: z.number().nullable(),
});

export type ShieldRuleResult = z.infer<typeof ShieldRuleResultSchema>;

export const ShieldApplyResultSchema = z.object({
  dryRun: z.boolean(),
  zoneId: z.string(),
  zoneName: z.string().nullable(),
  /** exact requests, in execution order */
  plan: z.array(ShieldPlanStepSchema),
  /** per-rule outcome; empty for a dry run */
  results: z.array(ShieldRuleResultSchema),
  warnings: z.array(z.string()),
});

export type ShieldApplyResult = z.infer<typeof ShieldApplyResultSchema>;

/** GET /api/shield/status */
export const ShieldRuleStateSchema = z.object({
  rule: z.string(),
  label: z.string(),
  /** `unknown` when Cloudflare would not tell us (token scope, API error) */
  state: z.enum(["on", "off", "unknown"]),
  detail: z.string(),
});

export type ShieldRuleState = z.infer<typeof ShieldRuleStateSchema>;

export const ShieldStatusSchema = z.object({
  zoneId: z.string(),
  zoneName: z.string().nullable(),
  rules: z.array(ShieldRuleStateSchema),
  /** settings stored by the last (non dry-run) apply, null if never applied */
  configured: z
    .object({
      rules: ShieldRuleSelectionSchema,
      rateLimitPathPrefix: z.string(),
      rateLimitRequestsPerPeriod: z.number(),
      cachePathPrefix: z.string(),
      cacheTtlSeconds: z.number(),
    })
    .nullable(),
  lastAppliedAt: z.string().nullable(),
  lastResults: z.array(ShieldRuleResultSchema),
});

export type ShieldStatus = z.infer<typeof ShieldStatusSchema>;

/** GET /api/shield - one row per zone that Auto-Shield has been applied to. */
export const ShieldZoneViewSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  zoneId: z.string(),
  zoneName: z.string().nullable(),
  rules: ShieldRuleSelectionSchema,
  rateLimitPathPrefix: z.string(),
  rateLimitRequestsPerPeriod: z.number().int(),
  cachePathPrefix: z.string(),
  cacheTtlSeconds: z.number().int(),
  lastResults: z.array(ShieldRuleResultSchema),
  lastAppliedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export type ShieldZoneView = z.infer<typeof ShieldZoneViewSchema>;

/** GET /api/shield/zones - zones the stored token can see (for the dashboard picker). */
export const ShieldZoneOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
});

export type ShieldZoneOption = z.infer<typeof ShieldZoneOptionSchema>;
