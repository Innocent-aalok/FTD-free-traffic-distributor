/**
 * Scoped App API Keys for runtime SDK traffic (`/api/v1/*`).
 *
 * Format: `ftd_app_<64 hex chars>` (32 random bytes). Only the SHA-256 hash is
 * stored, so a database dump cannot be replayed against the API; the plaintext
 * is returned exactly once by POST /api/app-keys and never again.
 *
 * Admin key comparison reuses the timing-safe helpers from `lib/auth.ts`.
 */
import { APP_KEY_PREFIX } from "@ftd/shared";
import { constantTimeEqual } from "./auth.js";

const KEY_RANDOM_BYTES = 32;
const PREFIX_DISPLAY_CHARS = 10;
const ENCODER = new TextEncoder();

export class AppKeyError extends Error {
  code: string;
  constructor(
    readonly status: number,
    message: string,
    code = "APP_KEY_ERROR",
  ) {
    super(message);
    this.code = code;
  }
}

/** `ftd_app_` + 64 lowercase hex characters. */
export function generateAppKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(KEY_RANDOM_BYTES));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${APP_KEY_PREFIX}${hex}`;
}

/** Identifiable prefix shown in the dashboard: `ftd_app_` + the first 10 chars. */
export function appKeyDisplayPrefix(key: string): string {
  return key.slice(0, APP_KEY_PREFIX.length + PREFIX_DISPLAY_CHARS);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Timing-safe check of a presented key against the stored hash (both SHA-256 hex, 64 chars). */
export async function verifyAppKey(presented: string, storedHashHex: string): Promise<boolean> {
  const presentedHash = await sha256Hex(presented);
  return constantTimeEqual(ENCODER.encode(presentedHash), ENCODER.encode(storedHashHex));
}

export function parseScopes(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}
