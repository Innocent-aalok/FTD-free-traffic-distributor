import type {
  CreateEmailProviderInput,
  EmailProviderId,
  EmailProviderView,
  SendEmailInput,
  SendEmailResult,
  UpdateEmailProviderInput,
} from "@ftd/shared";
import { EMAIL_DAILY_DEFAULTS } from "@ftd/shared";
import type { Env } from "../db/index.js";
import { HttpError } from "../lib/auth.js";
import { BadRequestError, newId, nowIso } from "../lib/util.js";
import { openConnection } from "./connections.js";

/**
 * Email fallback router.
 *
 * An ordered pool of email provider connections. A send picks the first enabled
 * provider that still has daily quota left, delivers via the provider's real
 * HTTP API, and on a `429` (quota) or `5xx` (provider outage) automatically
 * retries with the next provider in priority order. Every failover is written
 * to the audit log. `sentToday` resets when the UTC date rolls over.
 */

const PROVIDER_COLUMNS =
  "id, connection_id, provider_id, priority, daily_limit, sent_today, last_reset_date, enabled, created_at, updated_at";

export const EMAIL_PROVIDER_IDS: readonly EmailProviderId[] = ["resend", "brevo", "mailjet"];

export type EmailProviderRow = {
  id: string;
  connection_id: string;
  provider_id: string;
  priority: number;
  daily_limit: number;
  sent_today: number;
  last_reset_date: string;
  enabled: number;
  created_at: string;
  updated_at: string;
};

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function emailProviderView(row: EmailProviderRow): EmailProviderView {
  return {
    id: row.id,
    connectionId: row.connection_id,
    providerId: row.provider_id as EmailProviderId,
    priority: row.priority,
    dailyLimit: row.daily_limit,
    sentToday: row.sent_today,
    lastResetDate: row.last_reset_date,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Resets the daily counter in memory when the UTC date has rolled over. */
function applyRollover(row: EmailProviderRow): EmailProviderRow {
  const today = todayUtc();
  if (row.last_reset_date === today) return row;
  return { ...row, sent_today: 0, last_reset_date: today };
}

async function fetchProviders(env: Env): Promise<EmailProviderRow[]> {
  const rows = await env.DB.prepare(`SELECT ${PROVIDER_COLUMNS} FROM email_providers`).all<EmailProviderRow>();
  return rows.results ?? [];
}

export async function getEmailProviderRow(env: Env, id: string): Promise<EmailProviderRow> {
  const row = await env.DB.prepare(`SELECT ${PROVIDER_COLUMNS} FROM email_providers WHERE id = ?`).bind(id).first<EmailProviderRow>();
  if (!row) throw new HttpError(404, "email provider not found", "EMAIL_PROVIDER_NOT_FOUND");
  return row;
}

// ---------------------------------------------------------------------------
// Provider HTTP adapters (mocked in tests via the global fetch mock)
// ---------------------------------------------------------------------------

export type ProviderSendOutcome = { ok: true; messageId: string } | { ok: false; status: number; detail: string };

/** Base URLs default to the real providers; tests and verify scripts can point them at a stand-in via env vars. */
function emailBaseUrl(env: Env, key: "FTD_EMAIL_RESEND_URL" | "FTD_EMAIL_BREVO_URL" | "FTD_EMAIL_MAILJET_URL", fallback: string): string {
  const base = env[key];
  return base ? base.replace(/\/$/, "") : fallback;
}

/**
 * POST https://api.resend.com/emails - Bearer auth, `to` is an array,
 * `reply_to` underscore-cased; response `{ id }`.
 */
async function sendResend(env: Env, credentials: Record<string, string>, input: SendEmailInput): Promise<ProviderSendOutcome> {
  const res = await fetch(`${emailBaseUrl(env, "FTD_EMAIL_RESEND_URL", "https://api.resend.com")}/emails`, {
    method: "POST",
    headers: { authorization: `Bearer ${credentials.api_key}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: input.from,
      to: [input.to],
      subject: input.subject,
      html: input.html,
      text: input.text,
      reply_to: input.replyTo,
    }),
  });
  return providerOutcome(res, (body) => String(body.id ?? ""));
}

/**
 * POST https://api.brevo.com/v3/smtp/email - `api-key` header,
 * `sender`/`to`/`replyTo` objects, `htmlContent`/`textContent`; response `{ messageId }`.
 */
async function sendBrevo(env: Env, credentials: Record<string, string>, input: SendEmailInput): Promise<ProviderSendOutcome> {
  const res = await fetch(`${emailBaseUrl(env, "FTD_EMAIL_BREVO_URL", "https://api.brevo.com")}/v3/smtp/email`, {
    method: "POST",
    headers: { "api-key": credentials.api_key ?? "", "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: input.from },
      to: [{ email: input.to }],
      subject: input.subject,
      htmlContent: input.html,
      textContent: input.text,
      replyTo: input.replyTo ? { email: input.replyTo } : undefined,
    }),
  });
  return providerOutcome(res, (body) => String(body.messageId ?? ""));
}

/**
 * POST https://api.mailjet.com/v3.1/send - HTTP Basic auth (public:private key),
 * `Messages[]` with `From`/`To`/`HTMLPart`/`TextPart`; response
 * `{ Messages: [{ Status: "success", To: [{ MessageID }] }] }`.
 */
async function sendMailjet(env: Env, credentials: Record<string, string>, input: SendEmailInput): Promise<ProviderSendOutcome> {
  // Mailjet authenticates with the public API key : private secret key pair
  const res = await fetch(`${emailBaseUrl(env, "FTD_EMAIL_MAILJET_URL", "https://api.mailjet.com")}/v3.1/send`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${credentials.api_key}:${credentials.secret_key}`)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      Messages: [
        {
          From: { Email: input.from },
          To: [{ Email: input.to }],
          Subject: input.subject,
          HTMLPart: input.html,
          TextPart: input.text,
        },
      ],
    }),
  });
  return providerOutcome(res, (body) => {
    const message = body.Messages?.[0];
    return message ? String(message.To?.[0]?.MessageID ?? "") : "";
  });
}

async function providerOutcome(
  res: Response,
  messageIdOf: (body: any) => string,
): Promise<ProviderSendOutcome> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const detail = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
    return { ok: false, status: res.status, detail };
  }
  const messageId = messageIdOf(body);
  if (!messageId) {
    return { ok: false, status: res.status, detail: "provider returned no message id" };
  }
  return { ok: true, messageId };
}

const EMAIL_ADAPTERS: Record<EmailProviderId, (env: Env, credentials: Record<string, string>, input: SendEmailInput) => Promise<ProviderSendOutcome>> = {
  resend: sendResend,
  brevo: sendBrevo,
  mailjet: sendMailjet,
};

// ---------------------------------------------------------------------------
// CRUD used by the admin routes
// ---------------------------------------------------------------------------

export async function createEmailProvider(env: Env, input: CreateEmailProviderInput): Promise<EmailProviderRow> {
  const conn = await env.DB
    .prepare("SELECT id, provider_id FROM provider_connections WHERE id = ?")
    .bind(input.connectionId)
    .first<{ id: string; provider_id: string }>();
  if (!conn) throw new HttpError(404, "provider connection not found", "CONNECTION_NOT_FOUND");
  if (!EMAIL_PROVIDER_IDS.includes(conn.provider_id as EmailProviderId)) {
    throw new BadRequestError(`provider ${conn.provider_id} is not an email provider`);
  }
  const id = newId();
  const now = nowIso();
  const dailyLimit = input.dailyLimit ?? EMAIL_DAILY_DEFAULTS[conn.provider_id as EmailProviderId];
  await env.DB
    .prepare(
      `INSERT INTO email_providers (id, connection_id, provider_id, priority, daily_limit, sent_today, last_reset_date, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .bind(id, input.connectionId, conn.provider_id, input.priority, dailyLimit, todayUtc(), input.enabled ? 1 : 0, now, now)
    .run();
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("email.provider.create", `${conn.provider_id} added (priority ${input.priority}, limit ${dailyLimit}/day)`, now)
    .run();
  return getEmailProviderRow(env, id);
}

export async function updateEmailProvider(env: Env, id: string, input: UpdateEmailProviderInput): Promise<EmailProviderRow> {
  const row = await getEmailProviderRow(env, id);
  const next = {
    priority: input.priority ?? row.priority,
    dailyLimit: input.dailyLimit ?? row.daily_limit,
    enabled: input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
  };
  await env.DB
    .prepare("UPDATE email_providers SET priority = ?, daily_limit = ?, enabled = ?, updated_at = ? WHERE id = ?")
    .bind(next.priority, next.dailyLimit, next.enabled, nowIso(), id)
    .run();
  return getEmailProviderRow(env, id);
}

export async function deleteEmailProvider(env: Env, id: string): Promise<void> {
  const row = await getEmailProviderRow(env, id);
  await env.DB.prepare("DELETE FROM email_providers WHERE id = ?").bind(id).run();
  await env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("email.provider.delete", `${row.provider_id} removed from the email pool`, nowIso())
    .run();
}

export async function emailPoolSummary(env: Env): Promise<{ providers: EmailProviderView[] }> {
  const rows = (await fetchProviders(env))
    .map(applyRollover)
    .sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
  return { providers: rows.map(emailProviderView) };
}

// ---------------------------------------------------------------------------
// Send with failover
// ---------------------------------------------------------------------------

/** True when the next provider in the pool should take over. */
export function isFailoverStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Sends through the pool. Only `429` and `5xx` responses trigger a failover;
 * other `4xx` mean the request itself is bad, so it surfaces immediately.
 * Quota-exhausted or disabled providers are skipped before any request is sent.
 */
export async function sendWithFailover(env: Env, input: SendEmailInput): Promise<SendEmailResult> {
  const rows = (await fetchProviders(env))
    .map(applyRollover)
    .filter((r) => r.enabled === 1 && r.sent_today < r.daily_limit)
    .sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));

  if (rows.length === 0) {
    throw new HttpError(503, "no email provider in the pool has quota left today", "EMAIL_POOL_EXHAUSTED");
  }

  const attempts: string[] = [];
  for (const provider of rows) {
    const connection = await openConnection(env, provider.connection_id);
    const adapter = EMAIL_ADAPTERS[provider.provider_id as EmailProviderId];
    if (!adapter) {
      throw new HttpError(500, `unsupported email provider: ${provider.provider_id}`, "UNSUPPORTED_PROVIDER");
    }
    let outcome: ProviderSendOutcome;
    try {
      outcome = await adapter(env, connection.credentials, input);
    } catch (err) {
      // network-level failure counts like a provider outage: fail over
      outcome = { ok: false, status: 503, detail: err instanceof Error ? err.message : "provider request failed" };
    }
    attempts.push(provider.provider_id);

    if (outcome.ok) {
      const now = nowIso();
      // atomic rollover: when the UTC date has changed since the last send,
      // the counter starts from 1 again instead of limit+1
      await env.DB
        .prepare(
          "UPDATE email_providers SET sent_today = CASE WHEN last_reset_date != ? THEN 1 ELSE sent_today + 1 END, last_reset_date = ?, updated_at = ? WHERE id = ?",
        )
        .bind(todayUtc(), todayUtc(), now, provider.id)
        .run();
      if (attempts.length > 1) {
        await env.DB
          .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
          .bind("email.failover", `delivered via ${provider.provider_id} after ${attempts.length - 1} failover(s): ${attempts.slice(0, -1).join(", ")}`, now)
          .run();
      }
      return { provider: provider.provider_id as EmailProviderId, messageId: outcome.messageId, attempts: attempts.length };
    }

    if (isFailoverStatus(outcome.status)) {
      await env.DB
        .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
        .bind("email.failover", `${provider.provider_id} failed (${outcome.status}: ${outcome.detail}); trying the next provider`, nowIso())
        .run();
      continue;
    }
    throw new HttpError(502, `${provider.provider_id} rejected the email (${outcome.status}: ${outcome.detail})`, "EMAIL_PROVIDER_REJECTED");
  }

  throw new HttpError(
    503,
    `all email providers failed or are exhausted today (tried: ${attempts.join(", ")})`,
    "EMAIL_POOL_EXHAUSTED",
  );
}
