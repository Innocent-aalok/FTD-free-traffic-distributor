import { z } from "zod";

/** Provider ids come from the catalog, so the API and the SDK agree on the same set. */
import { PROVIDERS } from "./providers.js";

const providerIds = PROVIDERS.map((p) => p.id) as [string, ...string[]];

export const ProviderIdSchema = z.enum(providerIds);

export const ProviderCategorySchema = z.enum(["hosting", "storage", "email", "database"]);

export const ProviderTierSchema = z.enum(["commercial_safe", "non_commercial"]);

/** Public provider metadata (never contains credentials). */
export const ProviderPublicSchema = z.object({
  id: z.string(),
  label: z.string(),
  category: ProviderCategorySchema,
  tier: ProviderTierSchema,
  freeTierSummary: z.string(),
  /** free-tier caveat surfaced next to the badge (e.g. Supabase 7-day auto-pause) */
  warning: z.string().optional(),
  fields: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      placeholder: z.string().optional(),
      secret: z.boolean(),
      optional: z.boolean().optional(),
    }),
  ),
});

/**
 * Payload used to create or update a provider connection.
 * `credentials` is an open bag of named secrets; the control plane encrypts
 * the whole blob with AES-256-GCM before it touches the database.
 */
export const CreateProviderInputSchema = z.object({
  providerId: ProviderIdSchema,
  label: z.string().min(1).max(64).optional(),
  credentials: z.record(z.string(), z.string().min(1)),
});

export const UpdateProviderInputSchema = z.object({
  label: z.string().min(1).max(64).optional(),
  credentials: z.record(z.string(), z.string().min(1)).optional(),
  enabled: z.boolean().optional(),
});

export const CreateFailoverRuleInputSchema = z.object({
  providerId: ProviderIdSchema,
  metric: z.enum(["bandwidth_pct", "requests_pct", "storage_pct", "egress_pct", "emails_day_pct"]),
  thresholdPct: z.number().int().min(50).max(99),
});

/** What the dashboard shows for one stored provider connection (credentials masked). */
export const ProviderConnectionViewSchema = z.object({
  id: z.string(),
  providerId: ProviderIdSchema,
  label: z.string(),
  category: ProviderCategorySchema,
  tier: ProviderTierSchema,
  freeTierSummary: z.string(),
  warning: z.string().nullable(),
  enabled: z.boolean(),
  status: z.enum(["connected", "error", "paused"]),
  lastCheckedAt: z.string().nullable(),
  createdAt: z.string(),
  maskedCredentials: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      maskedValue: z.string(),
    }),
  ),
});

export const OverviewStatsSchema = z.object({
  providersByCategory: z.array(
    z.object({
      category: ProviderCategorySchema,
      total: z.number().int(),
      enabled: z.number().int(),
    }),
  ),
  failoverRulesTotal: z.number().int(),
  usageEvents24h: z.number().int(),
  auditEntries7d: z.number().int(),
  watchdogRuns24h: z.number().int(),
  /** Slice 2: DNS failover groups (with a switch threshold each) */
  failoverGroups: z.number().int().default(0),
  /** Slice 2: zones Auto-Shield has been applied to */
  shieldedZones: z.number().int().default(0),
  /** Slice 2: Supabase projects registered for keep-alive pings */
  keepaliveTargets: z.number().int().default(0),
});

export const UsageEventSchema = z.object({
  id: z.number().int(),
  providerId: z.string(),
  metric: z.string(),
  observedPct: z.number(),
  quotaPct: z.number(),
  createdAt: z.string(),
});

export const AuditLogEntrySchema = z.object({
  id: z.number().int(),
  action: z.string(),
  detail: z.string(),
  createdAt: z.string(),
});

export const LoginInputSchema = z.object({
  adminKey: z.string().min(8),
});

export const SuccessEnvelopeSchema = z.object({
  ok: z.literal(true),
  data: z.unknown(),
});

export const ErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  code: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Slice 3: app API keys, storage router, email router
// ---------------------------------------------------------------------------

export const APP_KEY_PREFIX = "ftd_app_";

export const AppKeyScopeSchema = z.enum(["storage:write", "email:send"]);

export const CreateAppKeyInputSchema = z.object({
  name: z.string().min(1).max(64),
  scopes: z.array(AppKeyScopeSchema).min(1),
});

/** View of a stored app key: never contains the plaintext key. */
export const AppKeyViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(AppKeyScopeSchema),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});

/** The only response that ever carries the plaintext key (POST /api/app-keys). */
export const AppKeyCreatedSchema = z.object({
  key: z.string(),
  view: AppKeyViewSchema,
});

export const StorageProviderIdSchema = z.enum([
  "cloudflare_r2",
  "backblaze_b2",
  "cloudinary",
  "supabase_storage",
]);

export const CreateStorageBucketInputSchema = z.object({
  connectionId: z.string().min(1),
  label: z.string().min(1).max(64).optional(),
  priority: z.number().int().min(1).max(999).default(1),
  /** public delivery base URL the SDK gets back, e.g. the R2 public bucket URL */
  publicBaseUrl: z.string().url(),
  storageLimitBytes: z.number().int().min(0).nullable().optional(),
  egressLimitBytes: z.number().int().min(0).nullable().optional(),
  classALimit: z.number().int().min(0).nullable().optional(),
  classBLimit: z.number().int().min(0).nullable().optional(),
  thresholdPercent: z.number().int().min(1).max(100).default(85),
  s3Region: z.string().min(1).max(32).optional(),
  enabled: z.boolean().default(true),
});

export const UpdateStorageBucketInputSchema = z.object({
  label: z.string().min(1).max(64).optional(),
  priority: z.number().int().min(1).max(999).optional(),
  publicBaseUrl: z.string().url().nullable().optional(),
  storageLimitBytes: z.number().int().min(0).nullable().optional(),
  egressLimitBytes: z.number().int().min(0).nullable().optional(),
  classALimit: z.number().int().min(0).nullable().optional(),
  classBLimit: z.number().int().min(0).nullable().optional(),
  thresholdPercent: z.number().int().min(1).max(100).optional(),
  s3Region: z.string().min(1).max(32).nullable().optional(),
  enabled: z.boolean().optional(),
});

/** View of a bucket row: catalog metadata + limits + tracked usage, no secrets. */
export const StorageBucketViewSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  providerId: StorageProviderIdSchema,
  label: z.string().nullable(),
  priority: z.number().int(),
  publicBaseUrl: z.string().nullable(),
  storageLimitBytes: z.number().nullable(),
  egressLimitBytes: z.number().nullable(),
  classALimit: z.number().nullable(),
  classBLimit: z.number().nullable(),
  storageUsedBytes: z.number(),
  egressUsedBytes: z.number(),
  classAUsed: z.number(),
  classBUsed: z.number(),
  thresholdPercent: z.number().int(),
  s3Region: z.string().nullable(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const StorageSummarySchema = z.object({
  pool: z.object({
    storageUsedBytes: z.number(),
    storageLimitBytes: z.number().nullable(),
    egressUsedBytes: z.number(),
    egressLimitBytes: z.number().nullable(),
    classAUsed: z.number(),
    classALimit: z.number().nullable(),
    classBUsed: z.number(),
    classBLimit: z.number().nullable(),
    enabledBuckets: z.number().int(),
    totalBuckets: z.number().int(),
  }),
  buckets: z.array(StorageBucketViewSchema),
});

export const PresignInputSchema = z.object({
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128),
  sizeBytes: z.number().int().min(1),
  folder: z.string().min(1).max(128).optional(),
});

export const PresignResultSchema = z.object({
  uploadId: z.string(),
  bucketId: z.string(),
  provider: StorageProviderIdSchema,
  objectKey: z.string(),
  upload: z.object({
    url: z.string(),
    method: z.enum(["PUT", "POST"]),
    headers: z.record(z.string(), z.string()).optional(),
    formFields: z.record(z.string(), z.string()).optional(),
  }),
  publicUrl: z.string(),
  expiresInSec: z.number().int(),
});

export const ConfirmUploadInputSchema = z.object({
  uploadId: z.string().min(1),
  actualBytes: z.number().int().min(1).optional(),
});

export const ConfirmUploadResultSchema = z.object({
  uploadId: z.string(),
  status: z.literal("confirmed"),
  publicUrl: z.string(),
  /** true when this call was a repeat: counters did not move again */
  alreadyConfirmed: z.boolean(),
});

export const EmailProviderIdSchema = z.enum(["resend", "brevo", "mailjet"]);

/** Free-tier daily defaults per the provider pricing pages (emails/day). */
export const EMAIL_DAILY_DEFAULTS: Record<EmailProviderId, number> = {
  resend: 100,
  brevo: 300,
  mailjet: 200,
};

export const CreateEmailProviderInputSchema = z.object({
  connectionId: z.string().min(1),
  priority: z.number().int().min(1).max(999).default(1),
  dailyLimit: z.number().int().min(1).max(100000).optional(),
  enabled: z.boolean().default(true),
});

export const UpdateEmailProviderInputSchema = z.object({
  priority: z.number().int().min(1).max(999).optional(),
  dailyLimit: z.number().int().min(1).max(100000).optional(),
  enabled: z.boolean().optional(),
});

export const EmailProviderViewSchema = z.object({
  id: z.string(),
  connectionId: z.string(),
  providerId: EmailProviderIdSchema,
  priority: z.number().int(),
  dailyLimit: z.number().int(),
  sentToday: z.number().int(),
  lastResetDate: z.string(),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SendEmailInputSchema = z.object({
  from: z.string().email(),
  to: z.string().email(),
  subject: z.string().min(1).max(255),
  html: z.string().optional(),
  text: z.string().optional(),
  replyTo: z.string().email().optional(),
});

export const SendEmailResultSchema = z.object({
  provider: EmailProviderIdSchema,
  messageId: z.string(),
  attempts: z.number().int().min(1),
});

export type CreateProviderInput = z.infer<typeof CreateProviderInputSchema>;
export type UpdateProviderInput = z.infer<typeof UpdateProviderInputSchema>;
export type CreateFailoverRuleInput = z.infer<typeof CreateFailoverRuleInputSchema>;
export type ProviderConnectionView = z.infer<typeof ProviderConnectionViewSchema>;
export type OverviewStats = z.infer<typeof OverviewStatsSchema>;
export type UsageEvent = z.infer<typeof UsageEventSchema>;
export type AuditLogEntry = z.infer<typeof AuditLogEntrySchema>;

export type AppKeyScope = z.infer<typeof AppKeyScopeSchema>;
export type CreateAppKeyInput = z.infer<typeof CreateAppKeyInputSchema>;
export type AppKeyView = z.infer<typeof AppKeyViewSchema>;
export type AppKeyCreated = z.infer<typeof AppKeyCreatedSchema>;
export type StorageProviderId = z.infer<typeof StorageProviderIdSchema>;
export type CreateStorageBucketInput = z.infer<typeof CreateStorageBucketInputSchema>;
export type UpdateStorageBucketInput = z.infer<typeof UpdateStorageBucketInputSchema>;
export type StorageBucketView = z.infer<typeof StorageBucketViewSchema>;
export type StorageSummary = z.infer<typeof StorageSummarySchema>;
export type PresignInput = z.infer<typeof PresignInputSchema>;
export type PresignResult = z.infer<typeof PresignResultSchema>;
export type ConfirmUploadInput = z.infer<typeof ConfirmUploadInputSchema>;
export type ConfirmUploadResult = z.infer<typeof ConfirmUploadResultSchema>;
export type EmailProviderId = z.infer<typeof EmailProviderIdSchema>;
export type CreateEmailProviderInput = z.infer<typeof CreateEmailProviderInputSchema>;
export type UpdateEmailProviderInput = z.infer<typeof UpdateEmailProviderInputSchema>;
export type EmailProviderView = z.infer<typeof EmailProviderViewSchema>;
export type SendEmailInput = z.infer<typeof SendEmailInputSchema>;
export type SendEmailResult = z.infer<typeof SendEmailResultSchema>;

// ---------------------------------------------------------------------------
// Slice 4: site & repo scanner (engine: ./scanner.ts - ScanResult/ScanItem are
// the canonical types; the schemas here mirror them for runtime validation)
// ---------------------------------------------------------------------------

export const ScanRequestSchema = z
  .object({
    /** a live URL to fetch and inspect */
    url: z.string().url().optional(),
    /** an "owner/name" GitHub repo to inspect (optional githubToken below) */
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name").optional(),
    /** optional GitHub token (sent to the GitHub API only, never stored) */
    githubToken: z.string().min(1).optional(),
  })
  .refine((input) => Boolean(input.url ?? input.repo), { message: "provide a url or a repo" });

export const ScanItemViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  severity: z.enum(["critical", "warning", "ok"]),
  finding: z.string(),
  fixSnippet: z.string(),
  autoFixable: z.boolean(),
});

export const ScanResultViewSchema = z.object({
  url: z.string().nullable(),
  repo: z.string().nullable(),
  scannedAt: z.string(),
  score: z.number().int().min(0).max(100),
  items: z.array(ScanItemViewSchema),
  supabaseToR2Script: z.string().nullable(),
});

/** Row of GET /api/scanner/history (full findings are not repeated here). */
export const ScanHistoryViewSchema = z.object({
  id: z.number().int(),
  url: z.string().nullable(),
  repo: z.string().nullable(),
  score: z.number().int(),
  criticalCount: z.number().int(),
  warningCount: z.number().int(),
  hasR2Script: z.boolean(),
  createdAt: z.string(),
});

export type ScanRequest = z.infer<typeof ScanRequestSchema>;
export type ScanItemView = z.infer<typeof ScanItemViewSchema>;
export type ScanResultView = z.infer<typeof ScanResultViewSchema>;
export type ScanHistoryView = z.infer<typeof ScanHistoryViewSchema>;
