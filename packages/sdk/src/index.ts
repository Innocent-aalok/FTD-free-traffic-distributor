import { compressToWebP, compressionSupport, DEFAULT_MAX_WIDTH, isCompressibleImage } from "./compress.js";

/**
 * @ftd/sdk - the app-facing client for FTD hubs.
 *
 * `createFtdClient({ hubUrl, apiKey })` returns a client that talks to the hub's
 * runtime API (`/api/v1/*`) with a scoped App key - never the admin key:
 * - `upload(file)`      presign -> upload DIRECTLY to the chosen provider
 *                       (Cloudflare R2 / Backblaze B2 / Supabase via presigned
 *                       PUT, Cloudinary via signed form POST) -> confirm.
 *                       File bytes never pass through the hub (Zero Proxy Loop).
 *                       Raster images are compressed to WebP in the browser.
 * - `sendEmail(payload)` sends through the hub's email fallback pool.
 */

export { DEFAULT_MAX_WIDTH, DEFAULT_QUALITY } from "./compress.js";

export interface CreateFtdClientOptions {
  /** Hub origin, e.g. "https://ftd.example.com" (no trailing path needed). */
  hubUrl: string;
  /** Scoped App key (`ftd_app_...`) created in the dashboard, or the admin key. */
  apiKey: string;
  /** Fetch implementation override (tests, edge runtimes). Defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface UploadOptions {
  folder?: string;
  /** Set false to upload bytes untouched (default true for raster images in browsers). */
  compress?: boolean;
  maxWidth?: number;
  quality?: number;
  /** Overrides the filename sent to the hub (defaults to `File.name`). */
  filename?: string;
  /** Overrides the content type (defaults to `File.type`). */
  contentType?: string;
}

export interface PresignResponse {
  uploadId: string;
  bucketId: string;
  provider: string;
  objectKey: string;
  upload: {
    url: string;
    method: "PUT" | "POST";
    headers?: Record<string, string>;
    formFields?: Record<string, string>;
  };
  publicUrl: string;
  expiresInSec: number;
}

export interface ConfirmResponse {
  uploadId: string;
  status: "confirmed";
  publicUrl: string;
  alreadyConfirmed: boolean;
}

export interface UploadResult {
  uploadId: string;
  bucketId: string;
  provider: string;
  objectKey: string;
  publicUrl: string;
  originalBytes: number;
  uploadedBytes: number;
  /** 0..100, how much of the original size WebP compression saved. */
  compressionSavedPercent: number;
}

export interface SendEmailPayload {
  from: string;
  to: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
}

export interface SendEmailResult {
  provider: string;
  messageId: string;
  attempts: number;
}

export interface FtdClient {
  upload(file: Blob | File, options?: UploadOptions): Promise<UploadResult>;
  sendEmail(payload: SendEmailPayload): Promise<SendEmailResult>;
}

/** Structured error carrying the hub's error envelope. */
export class FtdError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "FtdError";
  }
}

type Envelope<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** Metadata the hub needs for any Blob/File. */
function fileMeta(file: Blob | File, options: UploadOptions = {}): { filename: string; contentType: string } {
  const name = options.filename ?? ("name" in file && typeof file.name === "string" && file.name ? file.name : "file");
  const type = options.contentType ?? file.type ?? "";
  return { filename: name, contentType: type || "application/octet-stream" };
}

export function createFtdClient(options: CreateFtdClientOptions): FtdClient {
  const hubUrl = options.hubUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch.bind(globalThis);

  async function request<T>(path: string, init: RequestInit): Promise<T> {
    const res = await doFetch(joinUrl(hubUrl, path), {
      ...init,
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    let body: Envelope<T> | null = null;
    try {
      body = (await res.json()) as Envelope<T>;
    } catch {
      body = null;
    }
    if (!res.ok || !body || !body.ok) {
      const error = body && !body.ok ? body.error : `HTTP ${res.status}`;
      const code = body && !body.ok ? body.code : undefined;
      throw new FtdError(res.status, error, code);
    }
    return body.data;
  }

  return {
    async upload(file: Blob | File, uploadOptions: UploadOptions = {}): Promise<UploadResult> {
      const meta = fileMeta(file, uploadOptions);
      const originalBytes = file.size;

      // compress raster images to WebP when the runtime can (browser); Node
      // and non-image files (incl. SVG/GIF) pass through untouched
      let payload: Blob = file;
      let contentType = meta.contentType;
      if (uploadOptions.compress !== false && isCompressibleImage(contentType) && compressionSupport().supported) {
        const compressed = await compressToWebP(file, {
          maxWidth: uploadOptions.maxWidth ?? DEFAULT_MAX_WIDTH,
          quality: uploadOptions.quality,
        });
        if (compressed) {
          payload = compressed;
          contentType = "image/webp";
        }
      }
      const compressionSavedPercent =
        originalBytes > 0 ? Math.round(((originalBytes - payload.size) / originalBytes) * 100) : 0;

      const presign = await request<PresignResponse>("/api/v1/storage/presign", {
        method: "POST",
        body: JSON.stringify({
          filename: meta.filename,
          contentType,
          sizeBytes: payload.size,
          folder: uploadOptions.folder,
        }),
      });

      // direct upload to the provider - the hub never sees these bytes
      const { upload } = presign;
      let uploaded: Response;
      if (upload.method === "POST" && upload.formFields) {
        const form = new FormData();
        for (const [key, value] of Object.entries(upload.formFields)) form.append(key, value);
        form.append("file", payload, meta.filename);
        uploaded = await doFetch(upload.url, { method: "POST", body: form });
      } else {
        uploaded = await doFetch(upload.url, { method: upload.method ?? "PUT", headers: upload.headers, body: payload });
      }
      if (!uploaded.ok) {
        throw new FtdError(uploaded.status, `direct upload to ${presign.provider} failed with HTTP ${uploaded.status}`);
      }

      const confirm = await request<ConfirmResponse>("/api/v1/storage/confirm", {
        method: "POST",
        body: JSON.stringify({ uploadId: presign.uploadId, actualBytes: payload.size }),
      });

      return {
        uploadId: confirm.uploadId,
        bucketId: presign.bucketId,
        provider: presign.provider,
        objectKey: presign.objectKey,
        publicUrl: confirm.publicUrl || presign.publicUrl,
        originalBytes,
        uploadedBytes: payload.size,
        compressionSavedPercent,
      };
    },

    async sendEmail(payload: SendEmailPayload): Promise<SendEmailResult> {
      return request<SendEmailResult>("/api/v1/email/send", { method: "POST", body: JSON.stringify(payload) });
    },
  };
}
