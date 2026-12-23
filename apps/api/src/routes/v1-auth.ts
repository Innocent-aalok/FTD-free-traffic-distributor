import type { Context, Next } from "hono";
import type { Env } from "../db/index.js";
import { extractKey, HttpError, isAppKey, sha256, timingSafeEqualBytes } from "../lib/auth.js";
import { parseScopes, verifyAppKey } from "../lib/appkeys.js";

/**
 * Auth for the runtime endpoints (`/api/v1/*`): accepts either the Admin key
 * (full access) or a scoped, non-revoked App API key (`ftd_app_...`).
 *
 * Scope isolation is enforced here: an App key only reaches endpoints behind
 * the matching scope, and the admin routes reject App keys outright (see
 * `requireAdmin`), so SDK credentials can never touch the control plane.
 */

export type V1Auth = { role: "admin" } | { role: "app"; keyId: string; scopes: string[] };

export type V1Env = { Bindings: Env; Variables: { v1Auth: V1Auth } };

type Ctx = Context<V1Env>;

/** Reads the App key or Admin key and attaches the auth result for the scope checks. */
export async function requireV1Auth(c: Ctx, next: Next) {
  const expected = c.env.FTD_ADMIN_KEY;
  if (!expected) {
    throw new HttpError(503, "Server misconfigured: FTD_ADMIN_KEY is not set", "SERVER_MISCONFIGURED");
  }
  const presented = extractKey(c);
  if (!presented) {
    throw new HttpError(401, "Missing API key (Authorization: Bearer or X-Api-Key)", "MISSING_KEY");
  }

  if (!isAppKey(presented)) {
    // Admin key path: same timing-safe comparison as the admin routes
    const [a, b] = await Promise.all([sha256(presented), sha256(expected)]);
    if (timingSafeEqualBytes(a, b)) {
      c.set("v1Auth", { role: "admin" });
      await next();
      return;
    }
    throw new HttpError(401, "Invalid API key", "INVALID_KEY");
  }

  // App key path: hash and compare against the stored hashes (revoked keys excluded)
  const rows = await c.env.DB
    .prepare("SELECT id, key_hash, scopes FROM app_api_keys WHERE revoked_at IS NULL")
    .all<{ id: string; key_hash: string; scopes: string }>();
  for (const row of rows.results ?? []) {
    if (await verifyAppKey(presented, row.key_hash)) {
      c.set("v1Auth", { role: "app", keyId: row.id, scopes: parseScopes(row.scopes) });
      await c.env.DB
        .prepare("UPDATE app_api_keys SET last_used_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), row.id)
        .run();
      await next();
      return;
    }
  }
  throw new HttpError(401, "Invalid or revoked app key", "INVALID_APP_KEY");
}

/** Middleware that requires a specific scope; the Admin key always passes. */
export function requireScope(scope: string) {
  return async (c: Ctx, next: Next) => {
    const auth = c.get("v1Auth");
    if (!auth) throw new HttpError(401, "Missing API key", "MISSING_KEY");
    if (auth.role === "admin") {
      await next();
      return;
    }
    if (!auth.scopes.includes(scope)) {
      throw new HttpError(403, `this app key is missing the "${scope}" scope`, "FORBIDDEN_SCOPE");
    }
    await next();
  };
}
