import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Encrypted provider connections.
 *
 * `credentialsCipher` holds the AES-256-GCM sealed credential blob (ciphertext+iv+tag,
 * base64). Plaintext secrets are never written to the database and never returned by
 * any API route - see `src/lib/crypto.ts`.
 */
export const providerConnections = sqliteTable("provider_connections", {
  id: text("id").primaryKey(), // nanoid-style uuid
  providerId: text("provider_id").notNull(), // catalog id, e.g. cloudflare_r2
  label: text("label"), // optional display label
  credentialsCipher: text("credentials_cipher").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  status: text("status").notNull().default("connected"), // connected | error | paused
  lastCheckedAt: text("last_checked_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Failover rules: at which observed quota % should routing move to the next provider. */
export const failoverRules = sqliteTable("failover_rules", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull(),
  metric: text("metric").notNull(), // bandwidth_pct | requests_pct | storage_pct | egress_pct | emails_day_pct
  thresholdPct: integer("threshold_pct").notNull(), // 50..99
  createdAt: text("created_at").notNull(),
});

/** Quota observations written by the watchdog cron and by usage polling. */
export const usageEvents = sqliteTable("usage_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  providerId: text("provider_id").notNull(),
  metric: text("metric").notNull(),
  observedPct: integer("observed_pct").notNull(),
  quotaPct: integer("quota_pct").notNull().default(100),
  createdAt: text("created_at").notNull(),
});

/** Append-only trail of every control-plane mutation (who did what, when). */
export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  action: text("action").notNull(),
  detail: text("detail").notNull(),
  createdAt: text("created_at").notNull(),
});

/**
 * Watchdog cron bookkeeping: what each sweep (cron every 15 min, or manual) did.
 * Slice 2 adds the trigger, a JSON summary and per-step counters.
 */
export const watchdogRuns = sqliteTable("watchdog_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ranAt: text("ran_at").notNull(),
  providersChecked: integer("providers_checked").notNull().default(0),
  rulesTriggered: integer("rules_triggered").notNull().default(0),
  trigger: text("trigger").notNull().default("cron"), // cron | manual
  status: text("status").notNull().default("ok"), // ok | error
  switches: integer("switches").notNull().default(0),
  pings: integer("pings").notNull().default(0),
  durationMs: integer("duration_ms").notNull().default(0),
  summary: text("summary"), // JSON WatchdogRunSummary
});

/**
 * Zones protected by Auto-Shield. Stores the settings of the last real apply and
 * its per-rule outcome; the live state is always re-read from Cloudflare.
 */
export const shieldZones = sqliteTable(
  "shield_zones",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id").notNull(), // cloudflare_pages connection (account_id + api_token)
    zoneId: text("zone_id").notNull(),
    zoneName: text("zone_name"),
    rules: text("rules").notNull(), // JSON ShieldRuleSelection
    rateLimitPathPrefix: text("rate_limit_path_prefix").notNull().default("/api"),
    rateLimitRequestsPerPeriod: integer("rate_limit_requests_per_period").notNull().default(50),
    cachePathPrefix: text("cache_path_prefix").notNull().default("/api"),
    cacheTtlSeconds: integer("cache_ttl_seconds").notNull().default(300),
    lastResults: text("last_results"), // JSON ShieldRuleResult[]
    lastAppliedAt: text("last_applied_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  // one stored configuration per zone and connection, so a re-apply updates in place
  (table) => [uniqueIndex("shield_zones_connection_zone_unique").on(table.connectionId, table.zoneId)],
);

/**
 * One proxied CNAME record plus the ordered hosting targets it can point at.
 * The active target is the one the record currently resolves to.
 */
export const failoverGroups = sqliteTable("failover_groups", {
  id: text("id").primaryKey(),
  domain: text("domain").notNull(),
  zoneId: text("zone_id").notNull(),
  recordName: text("record_name").notNull(),
  connectionId: text("connection_id").notNull(), // cloudflare_pages connection used for DNS edits
  proxied: integer("proxied", { mode: "boolean" }).notNull().default(true),
  activeTargetId: text("active_target_id"),
  dnsRecordId: text("dns_record_id"), // cached Cloudflare record id
  dnsStatus: text("dns_status").notNull().default("unknown"), // managed | unmanaged | missing | unknown
  dnsContent: text("dns_content"), // what the record pointed at when last verified
  lastCheckedAt: text("last_checked_at"), // last watchdog evaluation
  thresholdPercent: integer("threshold_percent").notNull().default(85),
  commercialSafeOnly: integer("commercial_safe_only", { mode: "boolean" }).notNull().default(true),
  cooldownMinutes: integer("cooldown_minutes").notNull().default(30),
  failureThreshold: integer("failure_threshold").notNull().default(2),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  lastSwitchedAt: text("last_switched_at"),
  lastSwitchReason: text("last_switch_reason"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** A hosting target inside a failover group, with its latest usage and health observation. */
export const failoverTargets = sqliteTable(
  "failover_targets",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    providerId: text("provider_id").notNull(), // cloudflare_pages | netlify | vercel
    label: text("label"),
    priority: integer("priority").notNull(),
    cnameTarget: text("cname_target").notNull(),
    healthUrl: text("health_url"),
    connectionId: text("connection_id"), // optional provider connection for the usage adapter
    project: text("project"),
    monthlyQuotaBytes: integer("monthly_quota_bytes"), // null = provider default (see dns-switcher)
    usedBytes: integer("used_bytes"), // manual usage so far this month
    usagePct: integer("usage_pct"),
    usageSource: text("usage_source").notNull().default("none"), // api | manual | none
    usageMetric: text("usage_metric"),
    usageNote: text("usage_note"),
    usageUpdatedAt: text("usage_updated_at"),
    healthStatus: text("health_status").notNull().default("unknown"), // up | down | unknown
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastLatencyMs: integer("last_latency_ms"),
    lastCheckedAt: text("last_checked_at"),
    lastError: text("last_error"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("failover_targets_group_idx").on(table.groupId)],
);

/** Supabase projects kept awake by a periodic lightweight ping. */
export const keepaliveTargets = sqliteTable("keepalive_targets", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  url: text("url").notNull(),
  anonKeyCipher: text("anon_key_cipher"), // sealed anon key; null = health-endpoint ping
  pingPath: text("ping_path"), // null = /rest/v1/ (with key) or /auth/v1/health
  pingIntervalHours: integer("ping_interval_hours").notNull().default(72),
  status: text("status").notNull().default("never"), // never | ok | error
  lastPingAt: text("last_ping_at"), // last successful ping
  lastAttemptAt: text("last_attempt_at"),
  lastLatencyMs: integer("last_latency_ms"),
  lastError: text("last_error"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Scoped API keys for apps that talk to the runtime endpoints (`/api/v1/*`) via
 * `@ftd/sdk`. Only the SHA-256 hash is stored; the plaintext key is shown exactly
 * once on creation. An app key can never call the admin routes (`/api/*`).
 */
export const appApiKeys = sqliteTable("app_api_keys", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  keyHash: text("key_hash").notNull(), // sha256 hex of the full `ftd_app_...` key
  keyPrefix: text("key_prefix").notNull(), // `ftd_app_` + first 10 chars, for identification
  scopes: text("scopes").notNull(), // JSON array: storage:write | email:send
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"), // null = active
  createdAt: text("created_at").notNull(),
});

/**
 * One entry of the multi-bucket storage pool. Points at an existing storage
 * provider connection; `priority` decides routing order (1 = tried first;
 * Cloudflare R2 is #1 by default because of zero egress). Usage counters are
 * tracked locally - providers do not expose free-tier quota on demand.
 */
export const storageBuckets = sqliteTable("storage_buckets", {
  id: text("id").primaryKey(),
  connectionId: text("connection_id").notNull(), // provider_connections row
  providerId: text("provider_id").notNull(), // cloudflare_r2 | backblaze_b2 | cloudinary | supabase_storage
  label: text("label"),
  priority: integer("priority").notNull().default(1),
  publicBaseUrl: text("public_base_url"), // e.g. https://cdn.example.com or the R2 public bucket URL
  // monthly limits; null = unlimited
  storageLimitBytes: integer("storage_limit_bytes"),
  egressLimitBytes: integer("egress_limit_bytes"),
  classALimit: integer("class_a_limit"), // writes
  classBLimit: integer("class_b_limit"), // reads
  // local usage counters
  storageUsedBytes: integer("storage_used_bytes").notNull().default(0),
  egressUsedBytes: integer("egress_used_bytes").notNull().default(0),
  classAUsed: integer("class_a_used").notNull().default(0),
  classBUsed: integer("class_b_used").notNull().default(0),
  // switch to the next bucket once this share of any limit is reached
  thresholdPercent: integer("threshold_percent").notNull().default(85),
  // S3 region override (Backblaze B2 buckets live in a region, e.g. us-west-004)
  s3Region: text("s3_region"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * A direct upload the control plane presigned. Bytes never pass through FTD
 * (Zero Proxy Loop): the SDK uploads straight to the provider, then confirms
 * here. Confirming is idempotent - the counters move exactly once.
 */
export const uploadIntents = sqliteTable("upload_intents", {
  id: text("id").primaryKey(), // the uploadId returned by presign
  bucketId: text("bucket_id").notNull(),
  objectKey: text("object_key").notNull(),
  contentType: text("content_type"),
  sizeBytes: integer("size_bytes").notNull(),
  actualBytes: integer("actual_bytes"), // set on confirm
  publicUrl: text("public_url").notNull(),
  status: text("status").notNull().default("pending"), // pending | confirmed
  createdAt: text("created_at").notNull(),
  confirmedAt: text("confirmed_at"),
});

/**
 * One entry of the email fallback pool. `sentToday` is tracked locally and
 * resets when the UTC date rolls over past `lastResetDate`.
 */
export const emailProviders = sqliteTable("email_providers", {
  id: text("id").primaryKey(),
  connectionId: text("connection_id").notNull(), // provider_connections row
  providerId: text("provider_id").notNull(), // resend | brevo | mailjet
  priority: integer("priority").notNull().default(1),
  dailyLimit: integer("daily_limit").notNull().default(100),
  sentToday: integer("sent_today").notNull().default(0),
  lastResetDate: text("last_reset_date").notNull(), // UTC YYYY-MM-DD
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Latest scan history of the site & repo scanner. Only the checklist summary is
 * stored (the items JSON); the generated migration script is regenerable and
 * stays in the scan response.
 */
export const siteScans = sqliteTable("site_scans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  url: text("url"),
  repo: text("repo"),
  score: integer("score").notNull(),
  items: text("items").notNull(), // JSON ScanItem[]
  hasR2Script: integer("has_r2_script", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
});
