import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { api, applyAllMigrations, auditActions, clearConnections, clearTables, count, fetchMock, seedConnection, testEnv } from "./helpers.js";

/**
 * Email fallback router: real provider payload shapes against the mock fetch,
 * failover on 429/5xx, immediate rejection on other 4xx, UTC day rollover,
 * quota-aware pool ordering and the 503 when everything is exhausted.
 */
const RESEND = "https://api.resend.com/emails";
const BREVO = "https://api.brevo.com/v3/smtp/email";
const MAILJET = "https://api.mailjet.com/v3.1/send";

const EMAIL = { from: "noreply@example.com", to: "user@example.com", subject: "Hello", html: "<p>Hi</p>", text: "Hi", replyTo: "support@example.com" };

async function addProvider(connectionId: string, overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await api("/api/email/providers", { body: { connectionId, priority: 1, ...overrides } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data;
}

async function send(): Promise<{ status: number; body: any }> {
  return api("/api/v1/email/send", { body: EMAIL });
}

beforeAll(async () => {
  await applyAllMigrations();
  fetchMock.install();
});

afterEach(async () => {
  await clearTables();
  await clearConnections();
  fetchMock.reset();
});

afterAll(() => fetchMock.uninstall());

describe("email pool CRUD", () => {
  it("rejects non-email connections", async () => {
    await seedConnection("r2-conn", "cloudflare_r2", { bucket: "b" });
    const res = await api("/api/email/providers", { body: { connectionId: "r2-conn" } });
    expect(res.status).toBe(400);
  });

  it("applies the free-tier daily defaults per provider", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    await seedConnection("mailjet-1", "mailjet", { api_key: "pub", secret_key: "priv" });
    expect((await addProvider("resend-1", { priority: 1 })).dailyLimit).toBe(100); // resend
    expect((await addProvider("brevo-1", { priority: 2 })).dailyLimit).toBe(300); // brevo
    expect((await addProvider("mailjet-1", { priority: 3 })).dailyLimit).toBe(200); // mailjet

    const pool = await api("/api/email/providers");
    expect(pool.body.data.providers.map((p: any) => p.providerId)).toEqual(["resend", "brevo", "mailjet"]);
    expect(pool.body.data.providers.every((p: any) => p.sentToday === 0)).toBe(true);
  });

  it("updates and deletes providers", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    const provider = await addProvider("resend-1");
    const patched = await api(`/api/email/providers/${provider.id}`, { method: "PATCH", body: { priority: 5, dailyLimit: 42, enabled: false } });
    expect(patched.body.data).toMatchObject({ priority: 5, dailyLimit: 42, enabled: false });
    const del = await api(`/api/email/providers/${provider.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(await count("email_providers")).toBe(0);
    const missing = await api(`/api/email/providers/${provider.id}`, { method: "PATCH", body: { priority: 1 } });
    expect(missing.status).toBe(404);
  });
});

describe("send with failover", () => {
  it("sends via the first provider and records the real payload shape", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await addProvider("resend-1");
    fetchMock.on("POST", RESEND, { status: 200, body: { id: "email-123" } });

    const { status, body } = await send();
    expect(status).toBe(202);
    expect(body.data).toEqual({ provider: "resend", messageId: "email-123", attempts: 1 });

    const call = fetchMock.calls[0]!;
    expect(call.url).toBe(RESEND);
    expect(call.headers.authorization).toBe("Bearer re_x");
    const payload = JSON.parse(call.body ?? "{}");
    // Resend: `to` is an array, `reply_to` is underscore-cased
    expect(payload).toMatchObject({ from: EMAIL.from, to: [EMAIL.to], subject: EMAIL.subject, html: EMAIL.html, reply_to: EMAIL.replyTo });

    const row = await testEnv.DB.prepare("SELECT sent_today FROM email_providers").first<{ sent_today: number }>();
    expect(row?.sent_today).toBe(1);
    // a successful first-try send is not logged as a failover
    expect((await auditActions()).filter((a) => a === "email.failover")).toHaveLength(0);
  });

  it("fails over to the next provider on a 429 and audits it", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    await addProvider("resend-1", { priority: 1 });
    await addProvider("brevo-1", { priority: 2 });
    fetchMock.on("POST", RESEND, { status: 429, body: { message: "Rate limit exceeded" } });
    fetchMock.on("POST", BREVO, { status: 201, body: { messageId: "<brevo-1@relay>" } });

    const { status, body } = await send();
    expect(status).toBe(202);
    expect(body.data).toEqual({ provider: "brevo", messageId: "<brevo-1@relay>", attempts: 2 });

    // Brevo shape: api-key header, sender/to objects, htmlContent/textContent, replyTo
    const brevoCall = fetchMock.calls.find((c) => c.url === BREVO)!;
    expect(brevoCall.headers["api-key"]).toBe("xkeysib");
    const payload = JSON.parse(brevoCall.body ?? "{}");
    expect(payload).toMatchObject({ sender: { email: EMAIL.from }, to: [{ email: EMAIL.to }], htmlContent: EMAIL.html, textContent: EMAIL.text, replyTo: { email: EMAIL.replyTo } });

    // one audit entry per failed provider + one for the delivery
    expect((await auditActions()).filter((a) => a === "email.failover")).toHaveLength(2);
    const brevoRow = await testEnv.DB.prepare("SELECT sent_today FROM email_providers WHERE provider_id = 'brevo'").first<{ sent_today: number }>();
    expect(brevoRow?.sent_today).toBe(1);
    const resendRow = await testEnv.DB.prepare("SELECT sent_today FROM email_providers WHERE provider_id = 'resend'").first<{ sent_today: number }>();
    expect(resendRow?.sent_today).toBe(0); // the failed attempt does not count
  });

  it("fails over on a 5xx provider outage", async () => {
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    await seedConnection("mailjet-1", "mailjet", { api_key: "pub", secret_key: "priv" });
    await addProvider("brevo-1", { priority: 1 });
    await addProvider("mailjet-1", { priority: 2 });
    fetchMock.on("POST", BREVO, { status: 502, body: { message: "upstream error" } });
    fetchMock.on("POST", MAILJET, { status: 200, body: { Messages: [{ Status: "success", To: [{ MessageID: 987654 }] }] } });

    const { body } = await send();
    expect(body.data).toEqual({ provider: "mailjet", messageId: "987654", attempts: 2 });
    // Mailjet shape: Basic auth + Messages[] with HTMLPart/TextPart
    const mailjetCall = fetchMock.calls.find((c) => c.url === MAILJET)!;
    expect(mailjetCall.headers.authorization).toBe(`Basic ${btoa("pub:priv")}`);
    const payload = JSON.parse(mailjetCall.body ?? "{}");
    expect(payload.Messages).toHaveLength(1);
    expect(payload.Messages[0]).toMatchObject({ From: { Email: EMAIL.from }, To: [{ Email: EMAIL.to }], Subject: EMAIL.subject, HTMLPart: EMAIL.html, TextPart: EMAIL.text });
  });

  it("skips providers whose daily quota is exhausted", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    const resend = await addProvider("resend-1", { priority: 1, dailyLimit: 100 });
    await addProvider("brevo-1", { priority: 2 });
    await testEnv.DB.prepare("UPDATE email_providers SET sent_today = daily_limit WHERE id = ?").bind(resend.id).run();
    fetchMock.on("POST", BREVO, { status: 201, body: { messageId: "<b@x>" } });

    const { body } = await send();
    expect(body.data.provider).toBe("brevo");
    expect(body.data.attempts).toBe(1);
    // resend was never contacted
    expect(fetchMock.calls.filter((c) => c.url === RESEND)).toHaveLength(0);
  });

  it("resets the daily counter when the UTC date rolls over", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    const resend = await addProvider("resend-1");
    await testEnv.DB
      .prepare("UPDATE email_providers SET sent_today = daily_limit, last_reset_date = ? WHERE id = ?")
      .bind(new Date(Date.now() - 86400_000).toISOString().slice(0, 10), resend.id)
      .run();
    fetchMock.on("POST", RESEND, { status: 200, body: { id: "fresh-day" } });

    const { body } = await send();
    expect(body.data).toEqual({ provider: "resend", messageId: "fresh-day", attempts: 1 });
    const row = await testEnv.DB.prepare("SELECT sent_today, last_reset_date FROM email_providers WHERE id = ?").bind(resend.id).first<{ sent_today: number; last_reset_date: string }>();
    expect(row?.sent_today).toBe(1);
    expect(row?.last_reset_date).toBe(new Date().toISOString().slice(0, 10));
  });

  it("surfaces other 4xx errors immediately without failing over", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    await addProvider("resend-1", { priority: 1 });
    await addProvider("brevo-1", { priority: 2 });
    fetchMock.on("POST", RESEND, { status: 422, body: { message: "validation error" } });

    const { status, body } = await send();
    expect(status).toBe(502);
    expect(body.code).toBe("EMAIL_PROVIDER_REJECTED");
    expect(body.error).toContain("resend");
    expect(fetchMock.calls.filter((c) => c.url === BREVO)).toHaveLength(0);
    // a rejected email must not count against any provider's quota
    const rows = await testEnv.DB.prepare("SELECT sent_today FROM email_providers").all<{ sent_today: number }>();
    expect(rows.results.every((r) => r.sent_today === 0)).toBe(true);
  });

  it("returns a structured 503 when every provider fails", async () => {
    await seedConnection("resend-1", "resend", { api_key: "re_x" });
    await seedConnection("brevo-1", "brevo", { api_key: "xkeysib" });
    await addProvider("resend-1", { priority: 1 });
    await addProvider("brevo-1", { priority: 2 });
    fetchMock.on("POST", RESEND, { status: 429, body: { message: "quota" } });
    fetchMock.on("POST", BREVO, { status: 500, body: { message: "boom" } });

    const { status, body } = await send();
    expect(status).toBe(503);
    expect(body.code).toBe("EMAIL_POOL_EXHAUSTED");
    expect(body.error).toContain("resend");
    expect(body.error).toContain("brevo");
  });

  it("returns 503 when the pool is empty", async () => {
    const { status, body } = await send();
    expect(status).toBe(503);
    expect(body.code).toBe("EMAIL_POOL_EXHAUSTED");
  });
});
