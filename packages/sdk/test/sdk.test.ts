import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFtdClient, FtdError } from "../src/index.js";

/**
 * The full SDK flows against a stubbed fetch: presign -> direct provider
 * upload -> confirm (both presigned-PUT and Cloudinary multipart variants),
 * sendEmail, error envelopes, and Node.js compression passthrough.
 */

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

const HUB = "https://hub.example.com";
const API_KEY = "ftd_app_" + "a".repeat(64);

const PRESIGNED = {
  uploadId: "up-1",
  bucketId: "bkt-1",
  provider: "cloudflare_r2",
  objectKey: "site/abcd1234-photo.png",
  upload: { url: "https://acct.r2.cloudflarestorage.com/bucket/site/abcd1234-photo.png?sig=1", method: "PUT" },
  publicUrl: "https://cdn.example.com/site/abcd1234-photo.png",
  expiresInSec: 600,
};

const CONFIRM = { uploadId: "up-1", status: "confirmed", publicUrl: PRESIGNED.publicUrl, alreadyConfirmed: false };

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });
}

const calls: Call[] = [];
let responder: (call: Call) => Response | undefined;

function installFetch(): void {
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      headers: Object.fromEntries(new Headers(init?.headers ?? {}).entries()),
      body: init?.body,
    };
    calls.push(call);
    const reply = responder(call);
    if (!reply) throw new Error(`unexpected fetch ${call.method} ${call.url}`);
    return reply;
  }) as typeof fetch);
}

beforeEach(() => {
  calls.length = 0;
  responder = () => undefined;
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("upload flow", () => {
  it("runs presign -> direct PUT -> confirm and reports the result", async () => {
    responder = (call) => {
      if (call.url === `${HUB}/api/v1/storage/presign`) return ok(PRESIGNED);
      if (call.url === `${HUB}/api/v1/storage/confirm`) return ok(CONFIRM);
      if (call.method === "PUT") return new Response("", { status: 200 }); // provider accepts the bytes
      return undefined;
    };
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    const file = new Blob(["png-bytes"], { type: "image/png" });
    const result = await client.upload(file, { folder: "site", filename: "photo.png" });

    expect(result).toMatchObject({
      uploadId: "up-1",
      bucketId: "bkt-1",
      provider: "cloudflare_r2",
      objectKey: PRESIGNED.objectKey,
      publicUrl: PRESIGNED.publicUrl,
      originalBytes: 9,
      uploadedBytes: 9,
      compressionSavedPercent: 0, // Node: no canvas, passthrough
    });

    expect(calls.map((c) => c.method)).toEqual(["POST", "PUT", "POST"]);
    const presignCall = calls[0]!;
    expect(presignCall.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(presignCall.body as string)).toEqual({
      filename: "photo.png",
      contentType: "image/png",
      sizeBytes: 9,
      folder: "site",
    });
    // the bytes went to the provider URL, not to the hub
    expect(calls[1]!.url).toBe(PRESIGNED.upload.url);
    expect(calls[1]!.body).toBe(file);
    const confirmCall = calls[2]!;
    expect(JSON.parse(confirmCall.body as string)).toEqual({ uploadId: "up-1", actualBytes: 9 });
  });

  it("falls back to File.name and skips compression when asked", async () => {
    responder = (call) => {
      if (call.url.endsWith("/presign")) return ok(PRESIGNED);
      if (call.url.endsWith("/confirm")) return ok(CONFIRM);
      if (call.method === "PUT") return new Response("", { status: 200 });
      return undefined;
    };
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    const file = new Blob(["raw"], { type: "image/jpeg" });
    await client.upload(file, { compress: false, filename: "shot.jpg" });
    expect(JSON.parse(calls[0]!.body as string)).toMatchObject({ filename: "shot.jpg", contentType: "image/jpeg" });
  });

  it("sends Cloudinary uploads as multipart form posts with the signed fields", async () => {
    responder = (call) => {
      if (call.url.endsWith("/presign")) {
        return ok({
          ...PRESIGNED,
          provider: "cloudinary",
          upload: {
            url: "https://api.cloudinary.com/v1_1/my-cloud/auto/upload",
            method: "POST",
            formFields: { api_key: "123", timestamp: "1737000000", public_id: PRESIGNED.objectKey, signature: "deadbeef" },
          },
        });
      }
      if (call.url.endsWith("/confirm")) return ok(CONFIRM);
      if (call.url.startsWith("https://api.cloudinary.com/")) return new Response("", { status: 200 });
      return undefined;
    };
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    const result = await client.upload(new Blob(["jpg-bytes"], { type: "image/jpeg" }), { filename: "hero.jpg" });

    expect(calls[1]!.method).toBe("POST");
    expect(calls[1]!.url).toBe("https://api.cloudinary.com/v1_1/my-cloud/auto/upload");
    const form = calls[1]!.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("api_key")).toBe("123");
    expect(form.get("signature")).toBe("deadbeef");
    expect(form.get("public_id")).toBe(PRESIGNED.objectKey);
    expect((form.get("file") as Blob).type).toBe("image/jpeg");
    expect(result.provider).toBe("cloudinary");
  });

  it("throws FtdError when the provider rejects the direct upload", async () => {
    responder = (call) => {
      if (call.url.endsWith("/presign")) return ok(PRESIGNED);
      return undefined;
    };
    vi.stubGlobal(
      "fetch",
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : String(input);
        if (url.endsWith("/presign")) return ok(PRESIGNED);
        if (url.endsWith("/confirm")) return ok(CONFIRM);
        return new Response("", { status: 403 });
      }) as typeof fetch,
    );
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    await expect(client.upload(new Blob(["x"], { type: "text/plain" }))).rejects.toMatchObject({
      name: "FtdError",
      status: 403,
      message: expect.stringContaining("direct upload"),
    });
  });
});

describe("sendEmail", () => {
  it("posts to /api/v1/email/send and returns the routing result", async () => {
    responder = (call) => (call.url.endsWith("/email/send") ? ok({ provider: "brevo", messageId: "<m@x>", attempts: 2 }) : undefined);
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    const result = await client.sendEmail({ from: "noreply@app.dev", to: "user@x.dev", subject: "Hi", html: "<b>Hi</b>" });
    expect(result).toEqual({ provider: "brevo", messageId: "<m@x>", attempts: 2 });
    expect(JSON.parse(calls[0]!.body as string)).toEqual({ from: "noreply@app.dev", to: "user@x.dev", subject: "Hi", html: "<b>Hi</b>" });
  });

  it("surfaces structured hub errors (scope missing, pool exhausted)", async () => {
    responder = (call) =>
      call.url.endsWith("/email/send")
        ? new Response(JSON.stringify({ ok: false, error: "this app key is missing the \"email:send\" scope", code: "FORBIDDEN_SCOPE" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          })
        : undefined;
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY });
    const err = await client.sendEmail({ from: "a@b.co", to: "c@d.co", subject: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(FtdError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("FORBIDDEN_SCOPE");
  });

  it("accepts a fetch override (edge runtimes, tests)", async () => {
    const custom = vi.fn(async () => ok({ provider: "resend", messageId: "1", attempts: 1 }));
    const client = createFtdClient({ hubUrl: HUB, apiKey: API_KEY, fetch: custom as unknown as typeof fetch });
    await client.sendEmail({ from: "a@b.co", to: "c@d.co", subject: "x" });
    expect(custom).toHaveBeenCalledOnce();
    const [url, init] = custom.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`${HUB}/api/v1/email/send`);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
  });
});
