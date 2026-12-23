import type { Context, Next } from "hono";
import { APP_KEY_PREFIX } from "@ftd/shared";
import type { Env } from "../db/index.js";

/**
 * Admin Key auth. FTD is a single-tenant, self-hosted control plane: one key,
 * sent as `X-Admin-Key` or `Authorization: Bearer <key>`.
 *
 * The comparison is timing-safe: both values are hashed with SHA-256 (so the
 * compared length is always 32 bytes regardless of key length) and the digests
 * are compared with Cloudflare Workers' native `crypto.subtle.timingSafeEqual`.
 * A constant-time XOR loop is kept as the fallback for runtimes without it.
 */
export class HttpError extends Error {
  code: string;

  constructor(
    readonly status: number,
    message: string,
    code = "UNAUTHORIZED",
  ) {
    super(message);
    this.code = code;
  }
}

export async function sha256(input: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
}

function extractKey(c: Context): string | null {
  const header = c.req.header("X-Admin-Key") ?? c.req.header("Authorization");
  if (!header) return null;
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  return header.trim();
}
export { extractKey };

export function isAppKey(value: string | null): boolean {
  return typeof value === "string" && value.startsWith(APP_KEY_PREFIX);
}

/**
 * Constant-time byte comparison. The loop always runs over the longer input and
 * folds the length difference into the accumulator, so the work done does not
 * reveal where (or whether) the inputs first differ.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/** Equal-length buffers only (SHA-256 digests): native timingSafeEqual, XOR fallback. */
export function timingSafeEqualBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const subtle = crypto.subtle as SubtleCrypto & Partial<Pick<SubtleCrypto, "timingSafeEqual">>;
  if (typeof subtle.timingSafeEqual === "function") {
    try {
      return subtle.timingSafeEqual(a, b);
    } catch {
      // timingSafeEqual throws on length mismatch; fall through to the loop, which handles it
    }
  }
  return constantTimeEqual(new Uint8Array(a), new Uint8Array(b));
}

export async function requireAdmin(c: Context<{ Bindings: Env }>, next: Next) {
  const expected = c.env.FTD_ADMIN_KEY;
  if (!expected) {
    throw new HttpError(503, "Server misconfigured: FTD_ADMIN_KEY is not set", "SERVER_MISCONFIGURED");
  }
  const presented = extractKey(c);
  if (!presented) {
    throw new HttpError(401, "Missing admin key (X-Admin-Key header)", "MISSING_KEY");
  }
  if (isAppKey(presented)) {
    // scoped App keys are for /api/v1/* runtime traffic only; say so explicitly
    throw new HttpError(403, "App keys cannot access admin routes; use the admin key", "APP_KEY_FORBIDDEN");
  }
  const [a, b] = await Promise.all([sha256(presented), sha256(expected)]);
  if (!timingSafeEqualBytes(a, b)) {
    throw new HttpError(401, "Invalid admin key", "INVALID_KEY");
  }
  await next();
}
