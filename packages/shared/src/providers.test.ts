import { describe, expect, it } from "vitest";
import { getProviderSpec, providersByCategory, PROVIDERS } from "./providers.js";
import { CreateProviderInputSchema } from "./schemas.js";

describe("provider catalog", () => {
  it("has unique provider ids", () => {
    const ids = PROVIDERS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives Cloudflare Pages commercial-safe priority for hosting", () => {
    const hosting = providersByCategory("hosting");
    expect(hosting[0]?.id).toBe("cloudflare_pages");
    expect(hosting.map((p) => p.tier)).toContain("commercial_safe");
  });

  it("badges Cloudflare Pages, R2 and the Supabase free plan as commercial-safe", () => {
    for (const id of ["cloudflare_pages", "cloudflare_r2", "supabase_db", "supabase_storage"] as const) {
      expect(getProviderSpec(id)?.tier).toBe("commercial_safe");
    }
  });

  it("warns that Supabase free projects auto-pause after 7 idle days", () => {
    for (const id of ["supabase_db", "supabase_storage"] as const) {
      const spec = getProviderSpec(id);
      expect(spec?.warning).toMatch(/7 days/);
      expect(spec?.warning).toMatch(/paus/i);
      // the old, incorrect claim must be gone
      expect(spec?.freeTierSummary).not.toMatch(/restrict commercial/i);
    }
  });

  it("badges Vercel Hobby as non-commercial so commercialSafeOnly failover skips it", () => {
    expect(getProviderSpec("vercel")?.tier).toBe("non_commercial");
    expect(getProviderSpec("vercel")?.freeTierSummary).toMatch(/non-commercial/);
  });

  it("describes at least one credential field per provider", () => {
    for (const p of PROVIDERS) {
      expect(p.fields.length).toBeGreaterThan(0);
    }
  });
});

describe("CreateProviderInputSchema", () => {
  it("accepts a known provider id with credentials", () => {
    const parsed = CreateProviderInputSchema.parse({
      providerId: "cloudflare_r2",
      credentials: { account_id: "abc", access_key_id: "k", secret_access_key: "s", bucket: "b" },
    });
    expect(parsed.providerId).toBe("cloudflare_r2");
  });

  it("rejects an unknown provider id", () => {
    expect(() =>
      CreateProviderInputSchema.parse({ providerId: "madeup_host", credentials: { a: "b" } }),
    ).toThrow();
  });
});
