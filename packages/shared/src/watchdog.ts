import { z } from "zod";
import { HttpUrlSchema } from "./failover.js";

/**
 * Watchdog + Supabase keep-alive contracts.
 *
 * The watchdog cron (every 15 minutes) polls failover targets, evaluates DNS
 * failover rules and sends keep-alive pings that stop Supabase free projects
 * from being paused after 7 days of low activity.
 */

/** POST /api/keepalive */
export const KeepaliveInputSchema = z.object({
  label: z.string().trim().min(1).max(64),
  /** Supabase project URL, e.g. `https://xyzcompany.supabase.co` */
  url: HttpUrlSchema,
  /**
   * Supabase anon (publishable) key. With a key the ping is a REST request
   * (`/rest/v1/`) which reaches the database; without one it is a lightweight
   * health-endpoint GET. Sealed with AES-256-GCM before it touches D1.
   */
  anonKey: z.string().trim().min(1).max(400).optional(),
  /** override the ping path, e.g. `/rest/v1/keep_alive?select=id&limit=1` */
  pingPath: z.string().trim().startsWith("/").max(300).optional(),
  /** hours between pings; 72 (default) leaves a wide margin under the 7-day pause */
  pingIntervalHours: z.number().int().min(1).max(168).default(72),
});

export type KeepaliveInput = z.infer<typeof KeepaliveInputSchema>;

/** PATCH /api/keepalive/:id */
export const KeepaliveUpdateInputSchema = z
  .object({
    label: z.string().trim().min(1).max(64),
    pingPath: z.string().trim().startsWith("/").max(300),
    pingIntervalHours: z.number().int().min(1).max(168),
    enabled: z.boolean(),
  })
  .partial();

export type KeepaliveUpdateInput = z.infer<typeof KeepaliveUpdateInputSchema>;

export const KeepaliveTargetViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  url: z.string(),
  /** rest = authenticated REST request (recommended); health = unauthenticated GET */
  pingMode: z.enum(["rest", "health"]),
  pingPath: z.string(),
  pingIntervalHours: z.number().int(),
  hasAnonKey: z.boolean(),
  status: z.enum(["never", "ok", "error"]),
  lastPingAt: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  lastLatencyMs: z.number().nullable(),
  lastError: z.string().nullable(),
  /** when the watchdog will ping next (null when disabled) */
  nextPingAt: z.string().nullable(),
  enabled: z.boolean(),
});

export type KeepaliveTargetView = z.infer<typeof KeepaliveTargetViewSchema>;

export const WatchdogRunStatusSchema = z.enum(["ok", "error"]);

/** Per-group outcome of one watchdog sweep. */
export const WatchdogGroupOutcomeSchema = z.object({
  groupId: z.string(),
  domain: z.string(),
  /** targets polled (usage adapter + health probe) */
  checked: z.number().int(),
  /** null when the active host is healthy; otherwise why it is in trouble */
  trouble: z.string().nullable(),
  action: z.enum(["none", "switched", "skipped", "error"]),
  detail: z.string(),
  switchedFrom: z.string().nullable(),
  switchedTo: z.string().nullable(),
});

export type WatchdogGroupOutcome = z.infer<typeof WatchdogGroupOutcomeSchema>;

export const WatchdogRunSummarySchema = z.object({
  groups: z.array(WatchdogGroupOutcomeSchema),
  keepalive: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      action: z.enum(["pinged", "skipped", "error"]),
      detail: z.string(),
    }),
  ),
  errors: z.array(z.string()),
});

export type WatchdogRunSummary = z.infer<typeof WatchdogRunSummarySchema>;

/** GET /api/watchdog/runs and the response of POST /api/watchdog/run. */
export const WatchdogRunViewSchema = z.object({
  id: z.number().int(),
  ranAt: z.string(),
  trigger: z.enum(["cron", "manual"]),
  status: WatchdogRunStatusSchema,
  /** failover targets polled + keep-alive targets attempted */
  providersChecked: z.number().int(),
  /** DNS switches performed */
  rulesTriggered: z.number().int(),
  switches: z.number().int(),
  pings: z.number().int(),
  durationMs: z.number().int(),
  summary: WatchdogRunSummarySchema,
});

export type WatchdogRunView = z.infer<typeof WatchdogRunViewSchema>;
