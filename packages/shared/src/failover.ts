import { z } from "zod";
import { ProviderTierSchema } from "./schemas.js";

/**
 * DNS failover contracts.
 *
 * A failover group owns one proxied (orange-cloud) CNAME record in a Cloudflare
 * zone and points it at the first healthy hosting target. Targets are tried in
 * `priority` order; a target whose free tier is not commercial-safe is skipped
 * while `commercialSafeOnly` is on.
 */

/** Hosting providers with a failover/usage adapter. */
export const FailoverProviderIdSchema = z.enum(["cloudflare_pages", "netlify", "vercel"]);

export type FailoverProviderId = z.infer<typeof FailoverProviderIdSchema>;

/** `www.example.com`, `example.com`, `my-site.pages.dev` - lowercase DNS names. */
export const HostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,}$/,
    "must be a DNS hostname such as www.example.com",
  );

export const HttpUrlSchema = z
  .string()
  .trim()
  .max(500)
  .regex(/^https?:\/\/[^\s]+$/i, "must be an http(s) URL");

export const FailoverTargetInputSchema = z.object({
  providerId: FailoverProviderIdSchema,
  label: z.string().trim().min(1).max(64).optional(),
  /** 1 = highest; the active host is replaced by the first eligible target in this order */
  priority: z.number().int().min(1).max(50),
  /** value written into the CNAME record, e.g. `my-site.pages.dev` or `cname.vercel-dns.com` */
  cnameTarget: HostnameSchema,
  /** public URL probed for health; defaults to `https://<cnameTarget>` */
  healthUrl: HttpUrlSchema.optional(),
  /** stored provider connection used by the usage adapter (optional) */
  connectionId: z.string().min(1).max(64).optional(),
  /** project/site name at the provider; defaults to the first label of the health host */
  project: z.string().trim().min(1).max(63).optional(),
  /** free-tier monthly traffic quota in bytes (manual tracking) */
  monthlyQuotaBytes: z.number().int().positive().optional(),
  /** manually reported usage so far this month in bytes (manual tracking) */
  usedBytes: z.number().int().min(0).optional(),
  /** manual usage as a percent of the quota (alternative to usedBytes) */
  usedPct: z.number().min(0).max(1000).optional(),
  enabled: z.boolean().default(true),
});

export type FailoverTargetInput = z.infer<typeof FailoverTargetInputSchema>;

/** POST /api/failover */
export const CreateFailoverGroupInputSchema = z.object({
  domain: HostnameSchema,
  /** Cloudflare zone that hosts the record */
  zoneId: z.string().trim().min(1).max(64),
  /** the proxied CNAME record FTD repoints, e.g. `www.example.com` */
  recordName: HostnameSchema,
  /** always true: the record stays behind Cloudflare's proxy so TLS never breaks on switch */
  proxied: z.literal(true).default(true),
  /** stored Cloudflare connection (account_id + API token) used for DNS edits */
  connectionId: z.string().min(1).max(64),
  targets: z.array(FailoverTargetInputSchema).min(2).max(10),
  /** active host is replaced once its usage reaches this percent of the monthly quota */
  thresholdPercent: z.number().int().min(50).max(99).default(85),
  /** skip hosts whose free tier is not commercial-safe (e.g. Vercel Hobby) */
  commercialSafeOnly: z.boolean().default(true),
  /** minutes between automatic switches (prevents DNS flapping); manual switches bypass it */
  cooldownMinutes: z.number().int().min(1).max(1440).default(30),
  /** consecutive failed health probes before a host counts as down */
  failureThreshold: z.number().int().min(1).max(10).default(2),
});

export type CreateFailoverGroupInput = z.infer<typeof CreateFailoverGroupInputSchema>;

/** PATCH /api/failover/:id */
export const UpdateFailoverGroupInputSchema = z
  .object({
    thresholdPercent: z.number().int().min(50).max(99),
    commercialSafeOnly: z.boolean(),
    cooldownMinutes: z.number().int().min(1).max(1440),
    failureThreshold: z.number().int().min(1).max(10),
    enabled: z.boolean(),
    /** move the group to another stored Cloudflare connection (e.g. after the old one was removed or its token expired) */
    connectionId: z.string().trim().min(1).max(64),
  })
  .partial();

export type UpdateFailoverGroupInput = z.infer<typeof UpdateFailoverGroupInputSchema>;

/** PATCH /api/failover/:id/targets/:targetId - target settings and manual usage. */
export const UpdateFailoverTargetInputSchema = z
  .object({
    label: z.string().trim().min(1).max(64),
    priority: z.number().int().min(1).max(50),
    healthUrl: HttpUrlSchema,
    connectionId: z.string().min(1).max(64),
    project: z.string().trim().min(1).max(63),
    monthlyQuotaBytes: z.number().int().positive(),
    usedBytes: z.number().int().min(0),
    usedPct: z.number().min(0).max(1000),
    enabled: z.boolean(),
  })
  .partial();

export type UpdateFailoverTargetInput = z.infer<typeof UpdateFailoverTargetInputSchema>;

/** POST /api/failover/:id/switch */
export const ManualSwitchInputSchema = z.object({
  /** switch to this target; omit to use the next healthy eligible one */
  targetId: z.string().min(1).max(64).optional(),
  /** create the CNAME record when it does not exist yet (default: fail with a hint) */
  createRecordIfMissing: z.boolean().default(false),
});

export type ManualSwitchInput = z.infer<typeof ManualSwitchInputSchema>;

export const FailoverTargetViewSchema = z.object({
  id: z.string(),
  providerId: FailoverProviderIdSchema,
  label: z.string(),
  priority: z.number().int(),
  cnameTarget: z.string(),
  healthUrl: z.string().nullable(),
  connectionId: z.string().nullable(),
  project: z.string().nullable(),
  monthlyQuotaBytes: z.number().nullable(),
  usedBytes: z.number().nullable(),
  tier: ProviderTierSchema,
  enabled: z.boolean(),
  /** may receive traffic: enabled, allowed by commercialSafeOnly, healthy, under the threshold */
  eligible: z.boolean(),
  /** why the target is not eligible, null when it is */
  ineligibleReason: z.string().nullable(),
  isActive: z.boolean(),
  usage: z.object({
    pct: z.number().nullable(),
    source: z.enum(["api", "manual", "none"]),
    metric: z.string().nullable(),
    updatedAt: z.string().nullable(),
    /** e.g. why the provider API could not be used */
    note: z.string().nullable(),
  }),
  health: z.object({
    status: z.enum(["up", "down", "unknown"]),
    consecutiveFailures: z.number().int(),
    latencyMs: z.number().nullable(),
    checkedAt: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export type FailoverTargetView = z.infer<typeof FailoverTargetViewSchema>;

export const FailoverGroupViewSchema = z.object({
  id: z.string(),
  domain: z.string(),
  zoneId: z.string(),
  recordName: z.string(),
  proxied: z.boolean(),
  connectionId: z.string(),
  thresholdPercent: z.number().int(),
  commercialSafeOnly: z.boolean(),
  cooldownMinutes: z.number().int(),
  failureThreshold: z.number().int(),
  enabled: z.boolean(),
  activeTargetId: z.string().nullable(),
  lastSwitchedAt: z.string().nullable(),
  lastSwitchReason: z.string().nullable(),
  /** true while an automatic switch is still blocked by the cooldown window */
  cooldown: z.object({
    active: z.boolean(),
    remainingMs: z.number().int(),
  }),
  dnsRecord: z.object({
    id: z.string().nullable(),
    /** managed: CNAME pointing at a target; unmanaged: points somewhere else; missing / unknown */
    status: z.enum(["managed", "unmanaged", "missing", "unknown"]),
    content: z.string().nullable(),
    proxied: z.boolean().nullable(),
  }),
  targets: z.array(FailoverTargetViewSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type FailoverGroupView = z.infer<typeof FailoverGroupViewSchema>;
