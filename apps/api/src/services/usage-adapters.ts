import type { FailoverProviderId } from "@ftd/shared";
import { CloudflareApiError, cfFetch } from "./cloudflare.js";

/**
 * Provider usage adapters for the DNS switcher.
 *
 * Only Cloudflare Pages exposes something that maps to its free quota (build
 * count). Vercel and Netlify have no bandwidth endpoint in their public REST
 * APIs, so their adapter verifies the token and reports `not_exposed`; the
 * switcher then falls back to the manually tracked usage plus the health probe.
 */

export type UsageFailureReason = "not_exposed" | "auth" | "forbidden" | "rate_limited" | "network" | "error";

export type UsageOutcome =
  | { ok: true; usedPct: number; metric: string; note: string }
  | { ok: false; reason: UsageFailureReason; message: string };

export const PAGES_FREE_BUILDS_PER_MONTH = 500;
/** Free-tier bandwidth quotas used when a target has no explicit quota. */
export const DEFAULT_QUOTA_BYTES: Record<FailoverProviderId, number | null> = {
  cloudflare_pages: null, // unlimited bandwidth and requests on Pages Free
  netlify: 100 * 1024 ** 3,
  vercel: 100 * 1024 ** 3,
};

export type AdapterContext = {
  project: string | null;
  credentials: Record<string, string> | null;
};

export function monthStartIso(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function mapCloudflareFailure(err: unknown, subject: string): UsageOutcome {
  if (err instanceof CloudflareApiError) {
    if (err.status === 0) return { ok: false, reason: "network", message: `${subject} API unreachable; using manual usage.` };
    if (err.status === 401 || err.status === 403) {
      return { ok: false, reason: err.status === 403 ? "forbidden" : "auth", message: `${subject} rejected the API token (HTTP ${err.status}); using manual usage.` };
    }
    // the live API answers an unusable token with HTTP 400 (code 9106), or 6111 when the value is not a token
    if (err.status === 400 && (err.cfCode === 9106 || err.cfCodes.includes(6111))) {
      return { ok: false, reason: "auth", message: `${subject} rejected the API token (HTTP 400, code ${err.cfCode}); using manual usage.` };
    }
    if (err.status === 429) return { ok: false, reason: "rate_limited", message: `${subject} rate-limited the request (HTTP 429); using manual usage.` };
  }
  const detail = err instanceof Error ? err.message : "unexpected error";
  return { ok: false, reason: "error", message: `${subject}: ${detail}; using manual usage.` };
}

const PAGES_PAGE_SIZE = 25;
const PAGES_MAX_PAGES = 20; // 500 deployments = the whole monthly build quota

async function cloudflarePagesUsage(ctx: AdapterContext, now: Date): Promise<UsageOutcome> {
  const accountId = ctx.credentials?.account_id;
  const token = ctx.credentials?.api_token;
  if (!accountId || !token) {
    return { ok: false, reason: "not_exposed", message: "No Cloudflare account on this target; using manual usage." };
  }
  if (!ctx.project) {
    return { ok: false, reason: "not_exposed", message: "No Pages project name on this target; using manual usage." };
  }
  const since = monthStartIso(now);
  let builds = 0;
  let truncated = false;
  try {
    for (let page = 1; page <= PAGES_MAX_PAGES; page++) {
      const batch = await cfFetch<{ created_on?: string }[]>(
        { token, accountId },
        "GET",
        `/accounts/${accountId}/pages/projects/${encodeURIComponent(ctx.project)}/deployments?per_page=${PAGES_PAGE_SIZE}&page=${page}`,
      );
      let freshInPage = 0;
      for (const deployment of batch) {
        if (deployment.created_on && deployment.created_on >= since) {
          builds += 1;
          freshInPage += 1;
        }
      }
      // deployments come back newest first: once a whole page is older than this month, stop
      if (batch.length < PAGES_PAGE_SIZE || freshInPage === 0) break;
      if (page === PAGES_MAX_PAGES) truncated = true;
    }
  } catch (err) {
    return mapCloudflareFailure(err, "Cloudflare Pages");
  }
  const usedPct = Math.min(100, Math.round((builds / PAGES_FREE_BUILDS_PER_MONTH) * 1000) / 10);
  return {
    ok: true,
    usedPct,
    metric: "builds",
    note: `${builds}${truncated ? "+" : ""} of ${PAGES_FREE_BUILDS_PER_MONTH} builds this month; bandwidth is unmetered on Pages Free.`,
  };
}

/** Vercel / Netlify: verify the token, then report that usage is not exposed. */
async function tokenCheck(apiUrl: string, provider: string, ctx: AdapterContext): Promise<UsageOutcome> {
  const token = ctx.credentials?.access_token;
  if (!token) {
    return { ok: false, reason: "not_exposed", message: `No ${provider} access token on this target; using manual usage.` };
  }
  try {
    const response = await fetch(apiUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    await response.body?.cancel();
    if (response.ok) {
      return { ok: false, reason: "not_exposed", message: `${provider} does not expose bandwidth usage in its API (token verified); using manual usage.` };
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: response.status === 403 ? "forbidden" : "auth", message: `${provider} rejected the access token (HTTP ${response.status}); using manual usage.` };
    }
    if (response.status === 429) {
      return { ok: false, reason: "rate_limited", message: `${provider} rate-limited the request (HTTP 429); using manual usage.` };
    }
    return { ok: false, reason: "error", message: `${provider} returned HTTP ${response.status}; using manual usage.` };
  } catch {
    return { ok: false, reason: "network", message: `${provider} API unreachable; using manual usage.` };
  }
}

export async function fetchProviderUsage(
  providerId: FailoverProviderId,
  ctx: AdapterContext,
  now = new Date(),
): Promise<UsageOutcome> {
  switch (providerId) {
    case "cloudflare_pages":
      return cloudflarePagesUsage(ctx, now);
    case "vercel":
      return tokenCheck("https://api.vercel.com/v2/user", "Vercel", ctx);
    case "netlify":
      return tokenCheck("https://api.netlify.com/api/v1/user", "Netlify", ctx);
  }
}
