import type { CreateFailoverGroupInput, FailoverGroupView } from "@ftd/shared";
import { api, CF, cfOk, fetchMock, GB, seedCloudflareConnection, seedConnection } from "./helpers.js";

/**
 * Mocked world of the DNS switcher tests: one zone whose `www.example.com`
 * CNAME points at Cloudflare Pages, and a group with the three default hosts
 * (Pages #1, Netlify #2, Vercel #3).
 */
export const ZONE = "zone-1";
export const RECORD = "www.example.com";
export const DNS_LIST = `${CF}/zones/${ZONE}/dns_records?per_page=100&page=1`;
export const DNS_PATCH = `${CF}/zones/${ZONE}/dns_records/rec-1`;
export const DNS_CREATE = `${CF}/zones/${ZONE}/dns_records`;

export const HOSTS = {
  pages: "my-site.pages.dev",
  netlify: "my-site.netlify.app",
  vercel: "cname.vercel-dns.com",
} as const;

export const PROBE_URL = Object.fromEntries(Object.entries(HOSTS).map(([key, host]) => [key, `https://${host}`])) as Record<keyof typeof HOSTS, string>;

export const VERCEL_USER = "https://api.vercel.com/v2/user";
export const NETLIFY_USER = "https://api.netlify.com/api/v1/user";

const PAGES_PAGE_SIZE = 25;
const PAGES_MAX_PAGES = 20;

export async function seedHostingConnections(): Promise<void> {
  await seedCloudflareConnection();
  await seedConnection("netlify-1", "netlify", { access_token: "netlify-token" });
  await seedConnection("vercel-1", "vercel", { access_token: "vercel-token" });
}

export type DnsRecordFixture = { id?: string; type: string; content: string } | null;

/** The zone's record list as `findDnsRecord` reads it (default: the CNAME pointing at Pages). */
export function mockDns(record: DnsRecordFixture = { type: "CNAME", content: HOSTS.pages }): void {
  fetchMock.on(
    "GET",
    DNS_LIST,
    cfOk(record ? [{ id: record.id ?? "rec-1", type: record.type, name: RECORD, content: record.content, proxied: true, ttl: 1 }] : []),
  );
}

/**
 * Cloudflare Pages deployments for a month with `builds` deploys: the newest
 * pages are from this month, the last page only from the previous one (which
 * is where the adapter stops paginating).
 */
export function mockPagesBuilds(builds: number): void {
  const freshOn = new Date().toISOString();
  const oldOn = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const pages = Math.min(PAGES_MAX_PAGES, Math.ceil(builds / PAGES_PAGE_SIZE) + 1);
  for (let page = 1; page <= pages; page++) {
    const freshInPage = Math.max(0, Math.min(PAGES_PAGE_SIZE, builds - (page - 1) * PAGES_PAGE_SIZE));
    const deployments = Array.from({ length: PAGES_PAGE_SIZE }, (_, i) => ({
      id: `deployment-${page}-${i}`,
      created_on: i < freshInPage ? freshOn : oldOn,
    }));
    fetchMock.on("GET", `${CF}/accounts/acct-123/pages/projects/my-site/deployments?per_page=${PAGES_PAGE_SIZE}&page=${page}`, cfOk(deployments));
  }
}

export type SweepOptions = {
  /** Pages builds this month (500 = 100 % of the free quota) */
  builds?: number;
  /** HTTP status of each health probe */
  pages?: number;
  netlify?: number;
  vercel?: number;
  /** status of the Vercel / Netlify token check (`cfError` style failures are plain HTTP statuses here) */
  vercelToken?: number;
  netlifyToken?: number;
  /** `cfError(...)` when the Pages deployments API rejects the token */
  pagesApi?: { status: number; body: string };
  record?: DnsRecordFixture;
};

/** Everything one sweep of the default group requests: usage reads, probes and the DNS record read. */
export function mockSweep(options: SweepOptions = {}): void {
  if (options.pagesApi) {
    fetchMock.on("GET", `${CF}/accounts/acct-123/pages/projects/my-site/deployments?per_page=25&page=1`, options.pagesApi);
  } else {
    mockPagesBuilds(options.builds ?? 100);
  }
  fetchMock.on("GET", VERCEL_USER, options.vercelToken ?? 200);
  fetchMock.on("GET", NETLIFY_USER, options.netlifyToken ?? 200);
  fetchMock.on("GET", PROBE_URL.pages, options.pages ?? 200);
  fetchMock.on("GET", PROBE_URL.netlify, options.netlify ?? 200);
  fetchMock.on("GET", PROBE_URL.vercel, options.vercel ?? 200);
  mockDns(options.record);
}

export function groupInput(overrides: Partial<CreateFailoverGroupInput> = {}): CreateFailoverGroupInput {
  const base: CreateFailoverGroupInput = {
    domain: "example.com",
    zoneId: ZONE,
    recordName: RECORD,
    connectionId: "cf-main",
    proxied: true,
    thresholdPercent: 85,
    commercialSafeOnly: true,
    cooldownMinutes: 30,
    failureThreshold: 2,
    targets: [
      { providerId: "cloudflare_pages", priority: 1, cnameTarget: HOSTS.pages, enabled: true },
      { providerId: "netlify", priority: 2, cnameTarget: HOSTS.netlify, connectionId: "netlify-1", monthlyQuotaBytes: 100 * GB, usedPct: 12, enabled: true },
      { providerId: "vercel", priority: 3, cnameTarget: HOSTS.vercel, connectionId: "vercel-1", monthlyQuotaBytes: 100 * GB, usedPct: 5, enabled: true },
    ],
  };
  return Object.assign(base, overrides);
}

/** Creates the default group (the DNS record points at Pages, so Pages is the active host). */
export async function createGroup(overrides: Partial<CreateFailoverGroupInput> = {}): Promise<FailoverGroupView> {
  mockDns();
  const { status, body } = await api<{ data: FailoverGroupView }>("/api/failover", { body: groupInput(overrides) });
  if (status !== 201) throw new Error(`group creation failed: HTTP ${status} ${JSON.stringify(body)}`);
  return body.data;
}

export const check = (groupId: string) => api(`/api/failover/${groupId}/check`, { method: "POST" });

/** Bodies of the DNS record PATCHes Cloudflare received (the repointing requests). */
export function dnsPatchBodies(): Array<{ type: string; name: string; content: string; ttl: number; proxied: boolean }> {
  return fetchMock.calls
    .filter((call) => call.method === "PATCH" && call.url === DNS_PATCH)
    .map((call) => JSON.parse(call.body ?? "{}"));
}

/** The three targets of the default group, in priority order. */
export function targetsOf(group: FailoverGroupView): { pages: FailoverGroupView["targets"][number]; netlify: FailoverGroupView["targets"][number]; vercel: FailoverGroupView["targets"][number] } {
  const [pages, netlify, vercel] = group.targets;
  if (!pages || !netlify || !vercel) throw new Error(`expected three targets, got ${group.targets.length}`);
  return { pages, netlify, vercel };
}
