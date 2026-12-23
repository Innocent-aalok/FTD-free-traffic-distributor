/**
 * Thin client for the Cloudflare API endpoints FTD uses. Every function maps to
 * one documented endpoint and returns the envelope's `result`; failures become
 * `CloudflareApiError` with the HTTP status and Cloudflare error code so callers
 * can explain a missing token scope instead of failing with a stack trace.
 */
export const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export class CloudflareApiError extends Error {
  /**
   * @param cfCode code of the first error in the envelope
   * @param cfCodes every code in the envelope: the first error, then its `error_chain`
   */
  constructor(
    message: string,
    readonly status: number,
    readonly cfCode: number | null,
    readonly cfCodes: number[] = [],
  ) {
    super(message);
    this.name = "CloudflareApiError";
  }
}

type CfError = { code: number; message: string; error_chain?: { code: number; message: string }[] };

type CfEnvelope<T> = {
  success: boolean;
  result: T;
  errors?: CfError[];
};

export type CfAuth = { token: string; accountId: string | null };

export type CfMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export async function cfFetch<T>(auth: CfAuth, method: CfMethod, path: string, body?: unknown): Promise<T> {
  const url = `${CF_API_BASE}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${auth.token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    throw new CloudflareApiError(`Cloudflare API unreachable: ${err instanceof Error ? err.message : "network error"}`, 0, null);
  }
  let envelope: CfEnvelope<T>;
  try {
    envelope = (await response.json()) as CfEnvelope<T>;
  } catch {
    throw new CloudflareApiError(`Cloudflare API returned a non-JSON response (HTTP ${response.status})`, response.status, null);
  }
  if (!envelope.success) {
    const first = envelope.errors?.[0];
    const suffix = first ? ` (code ${first.code})` : "";
    throw new CloudflareApiError(
      `Cloudflare API HTTP ${response.status}: ${first?.message ?? "request rejected"}${suffix}`,
      response.status,
      first?.code ?? null,
      (envelope.errors ?? []).flatMap((error) => [error.code, ...(error.error_chain ?? []).map((cause) => cause.code)]),
    );
  }
  return envelope.result;
}

/**
 * Human-readable explanation for the failures a self-hoster will actually hit.
 *
 * Cloudflare answers an unusable API token with HTTP 400, not 401 (envelopes
 * captured from the live API): code 6111 in the error chain when the stored
 * value is not an API token at all, and code 9106 when the token itself is
 * rejected.
 */
export function describeCloudflareError(err: unknown, permission: string): string {
  if (err instanceof CloudflareApiError) {
    if (err.cfCodes.includes(6111)) {
      return "The stored value is not a Cloudflare API token (Cloudflare: Invalid format for Authorization header, code 6111). Re-create the Cloudflare connection with an API token.";
    }
    if (err.status === 401 || err.cfCode === 9106) {
      return `Cloudflare rejected the API token (HTTP ${err.status}${err.cfCode !== null ? `, code ${err.cfCode}` : ""}). The token is invalid, expired or no longer active; re-create the Cloudflare connection with a valid token.`;
    }
    if (err.status === 403) {
      return `The API token is missing the ${permission} permission for this zone (HTTP 403). Edit the token in the Cloudflare dashboard and add it.`;
    }
    if (err.status === 429) {
      return "Cloudflare rate-limited the request (HTTP 429). Wait a minute and try again.";
    }
    if (err.status === 0) return err.message;
  }
  return err instanceof Error ? err.message : "unexpected Cloudflare API error";
}

export type CfZone = { id: string; name: string; status: string; plan?: { name?: string } };

export async function listZones(auth: CfAuth): Promise<CfZone[]> {
  const zones: CfZone[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await cfFetch<CfZone[]>(auth, "GET", `/zones?per_page=50&page=${page}`);
    zones.push(...batch);
    if (batch.length < 50) break;
  }
  return zones;
}

export async function getZone(auth: CfAuth, zoneId: string): Promise<CfZone> {
  return cfFetch<CfZone>(auth, "GET", `/zones/${zoneId}`);
}

export type CfDnsRecord = {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  ttl: number;
  comment?: string;
};

/** Finds the record named `name`; a CNAME wins over other record types with the same name. */
export async function findDnsRecord(auth: CfAuth, zoneId: string, name: string): Promise<CfDnsRecord | null> {
  const wanted = name.toLowerCase();
  let fallback: CfDnsRecord | null = null;
  for (let page = 1; page <= 10; page++) {
    const batch = await cfFetch<CfDnsRecord[]>(auth, "GET", `/zones/${zoneId}/dns_records?per_page=100&page=${page}`);
    for (const record of batch) {
      if (record.name.toLowerCase() !== wanted) continue;
      if (record.type === "CNAME") return record;
      fallback ??= record;
    }
    if (batch.length < 100) break;
  }
  return fallback;
}

export type CfCnameBody = { type: "CNAME"; name: string; content: string; ttl: 1; proxied: true; comment?: string };

export async function updateDnsRecord(auth: CfAuth, zoneId: string, recordId: string, body: CfCnameBody): Promise<CfDnsRecord> {
  return cfFetch<CfDnsRecord>(auth, "PATCH", `/zones/${zoneId}/dns_records/${recordId}`, body);
}

export async function createDnsRecord(auth: CfAuth, zoneId: string, body: CfCnameBody): Promise<CfDnsRecord> {
  return cfFetch<CfDnsRecord>(auth, "POST", `/zones/${zoneId}/dns_records`, body);
}

export type CfBotManagement = { fight_mode?: boolean };

export async function getBotManagement(auth: CfAuth, zoneId: string): Promise<CfBotManagement> {
  return cfFetch<CfBotManagement>(auth, "GET", `/zones/${zoneId}/bot_management`);
}

export async function setBotFightMode(auth: CfAuth, zoneId: string, enabled: boolean): Promise<CfBotManagement> {
  return cfFetch<CfBotManagement>(auth, "PUT", `/zones/${zoneId}/bot_management`, { fight_mode: enabled });
}

export type CfZoneSetting = { id: string; value: string };

export async function getZoneSetting(auth: CfAuth, zoneId: string, settingId: string): Promise<CfZoneSetting> {
  return cfFetch<CfZoneSetting>(auth, "GET", `/zones/${zoneId}/settings/${settingId}`);
}

export async function patchZoneSetting(auth: CfAuth, zoneId: string, settingId: string, value: string): Promise<CfZoneSetting> {
  return cfFetch<CfZoneSetting>(auth, "PATCH", `/zones/${zoneId}/settings/${settingId}`, { value });
}

export type CfRule = {
  id?: string;
  version?: string;
  action: string;
  description?: string;
  enabled: boolean;
  expression: string;
  ratelimit?: Record<string, unknown>;
  action_parameters?: Record<string, unknown>;
};

export type CfRuleset = { id: string; name: string; phase: string; version: string; rules?: CfRule[] };

/** The zone entrypoint of a phase, or null when the zone has no ruleset for it yet (HTTP 404). */
export async function getPhaseEntrypoint(auth: CfAuth, zoneId: string, phase: string): Promise<CfRuleset | null> {
  try {
    return await cfFetch<CfRuleset>(auth, "GET", `/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

export async function replacePhaseEntrypoint(auth: CfAuth, zoneId: string, phase: string, rules: CfRule[]): Promise<CfRuleset> {
  return cfFetch<CfRuleset>(auth, "PUT", `/zones/${zoneId}/rulesets/phases/${phase}/entrypoint`, { rules });
}

export async function appendPhaseRule(auth: CfAuth, zoneId: string, rulesetId: string, rule: CfRule): Promise<CfRuleset> {
  return cfFetch<CfRuleset>(auth, "POST", `/zones/${zoneId}/rulesets/${rulesetId}/rules`, rule);
}

export async function updatePhaseRule(auth: CfAuth, zoneId: string, rulesetId: string, ruleId: string, rule: CfRule): Promise<CfRuleset> {
  return cfFetch<CfRuleset>(auth, "PATCH", `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`, rule);
}
