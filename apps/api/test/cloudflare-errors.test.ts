import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CloudflareApiError, describeCloudflareError, getBotManagement, getZone, getZoneSetting, listZones } from "../src/services/cloudflare.js";
import { api, applyAllMigrations, CF, cfError, fetchMock, seedCloudflareConnection } from "./helpers.js";

/**
 * Error envelopes captured from the live Cloudflare API (2026-12-20) for an
 * unusable API token. Cloudflare answers them with HTTP 400 - not 401 - so they
 * are what a self-hoster with a mistyped, expired or deleted token really gets.
 */
const NOT_A_TOKEN = {
  status: 400,
  body: JSON.stringify({
    success: false,
    errors: [
      { code: 6003, message: "Invalid request headers", error_chain: [{ code: 6111, message: "Invalid format for Authorization header" }] },
    ],
    messages: [],
    result: null,
  }),
};

const REJECTED_TOKEN = {
  status: 400,
  body: JSON.stringify({
    success: false,
    errors: [{ code: 9106, message: "Authentication failed (status: 400)" }],
    messages: [],
    result: null,
  }),
};

const auth = { token: "not-a-real-token", accountId: null };

/** Runs a Cloudflare call that must fail and returns the error it threw. */
async function failure(run: () => Promise<unknown>): Promise<CloudflareApiError> {
  const err = await run().catch((caught: unknown) => caught);
  expect(err).toBeInstanceOf(CloudflareApiError);
  return err as CloudflareApiError;
}

beforeAll(async () => {
  await applyAllMigrations();
  await seedCloudflareConnection();
  fetchMock.install();
});

afterEach(() => {
  fetchMock.reset();
});

afterAll(() => {
  fetchMock.uninstall();
});

describe("Cloudflare error explanations", () => {
  it("explains a stored value that is not an API token (code 6003 with chain 6111)", async () => {
    fetchMock.on("GET", `${CF}/zones?per_page=50&page=1`, NOT_A_TOKEN);
    const err = await failure(() => listZones(auth));
    expect(err).toMatchObject({ status: 400, cfCode: 6003, cfCodes: [6003, 6111] });
    expect(describeCloudflareError(err, "Zone Read")).toBe(
      "The stored value is not a Cloudflare API token (Cloudflare: Invalid format for Authorization header, code 6111). Re-create the Cloudflare connection with an API token.",
    );
  });

  it("explains a rejected token (code 9106) and keeps a missing permission (403) distinct", async () => {
    fetchMock.on("GET", `${CF}/zones/zone-1/bot_management`, REJECTED_TOKEN);
    fetchMock.on("GET", `${CF}/zones/zone-1/settings/cache_rules`, cfError(403, 9109, "Unauthorized to access requested resource"));
    const rejected = await failure(() => getBotManagement(auth, "zone-1"));
    expect(rejected.cfCodes).toEqual([9106]);
    expect(describeCloudflareError(rejected, "Bot Management")).toBe(
      "Cloudflare rejected the API token (HTTP 400, code 9106). The token is invalid, expired or no longer active; re-create the Cloudflare connection with a valid token.",
    );
    const forbidden = await failure(() => getZoneSetting(auth, "zone-1", "cache_rules"));
    expect(describeCloudflareError(forbidden, "Cache Rules")).toBe(
      "The API token is missing the Cache Rules permission for this zone (HTTP 403). Edit the token in the Cloudflare dashboard and add it.",
    );
  });

  it("still explains rate limiting and an unreachable API", async () => {
    fetchMock.on("GET", `${CF}/zones/zone-1`, cfError(429, 429, "Rate limited"));
    const limited = await failure(() => getZone(auth, "zone-1"));
    expect(describeCloudflareError(limited, "Zone Read")).toBe(
      "Cloudflare rate-limited the request (HTTP 429). Wait a minute and try again.",
    );
    // no response is registered for zone-2: the mocked fetch throws, as a network failure would
    const unreachable = await failure(() => getZone(auth, "zone-2"));
    expect(unreachable.status).toBe(0);
    expect(describeCloudflareError(unreachable, "Zone Read")).toContain("Cloudflare API unreachable");
  });

  it("the zone picker route returns the explanation instead of the raw envelope", async () => {
    fetchMock.on("GET", `${CF}/zones?per_page=50&page=1`, NOT_A_TOKEN);
    const { status, body } = await api("/api/shield/zones?connectionId=cf-main");
    expect(status).toBe(502);
    expect(body.code).toBe("CLOUDFLARE_ERROR");
    expect(body.error).toContain("not a Cloudflare API token");
  });
});
