import {
  CreateAppKeyInputSchema,
  type AppKeyCreated,
  type AppKeyView,
} from "@ftd/shared";
import { Hono } from "hono";
import type { Env } from "../db/index.js";
import { HttpError, requireAdmin } from "../lib/auth.js";
import {
  appKeyDisplayPrefix,
  generateAppKey,
  parseScopes,
  sha256Hex,
  verifyAppKey,
} from "../lib/appkeys.js";
import { newId, nowIso, parseOrThrow } from "../lib/util.js";

/**
 * Scoped App API keys: admin CRUD. The plaintext key is returned exactly once,
 * by the POST response; afterwards only the `ftd_app_` prefix identifies a key.
 */
const appkeys = new Hono<{ Bindings: Env }>();

type KeyRow = {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

function keyView(row: KeyRow): AppKeyView {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: parseScopes(row.scopes) as AppKeyView["scopes"],
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

/** GET /api/app-keys - stored keys (prefixes only). */
appkeys.get("/", requireAdmin, async (c) => {
  const rows = await c.env.DB
    .prepare("SELECT id, name, key_prefix, scopes, last_used_at, revoked_at, created_at FROM app_api_keys ORDER BY created_at DESC")
    .all<KeyRow>();
  return c.json({ ok: true, data: { keys: (rows.results ?? []).map(keyView) } });
});

/** POST /api/app-keys - creates a key; the ONLY response carrying the plaintext. */
appkeys.post("/", requireAdmin, async (c) => {
  const input = parseOrThrow(CreateAppKeyInputSchema, await c.req.json().catch(() => null));
  const plaintext = generateAppKey();
  const id = newId();
  const now = nowIso();
  await c.env.DB
    .prepare("INSERT INTO app_api_keys (id, name, key_hash, key_prefix, scopes, last_used_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)")
    .bind(id, input.name, await sha256Hex(plaintext), appKeyDisplayPrefix(plaintext), JSON.stringify(input.scopes), now)
    .run();
  await c.env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("appkey.create", `key "${input.name}" created with scopes: ${input.scopes.join(", ")}`, now)
    .run();
  const view = keyView({
    id,
    name: input.name,
    key_prefix: appKeyDisplayPrefix(plaintext),
    scopes: JSON.stringify(input.scopes),
    last_used_at: null,
    revoked_at: null,
    created_at: now,
  });
  const body: AppKeyCreated = { key: plaintext, view };
  return c.json({ ok: true, data: body }, 201);
});

/** POST /api/app-keys/verify - validates a key without mutating anything (used by verify scripts). */
appkeys.post("/verify", requireAdmin, async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { key?: string };
  const presented = body.key ?? "";
  if (!presented.startsWith("ftd_app_")) {
    return c.json({ ok: true, data: { valid: false } });
  }
  const row = await c.env.DB
    .prepare("SELECT id, key_hash, revoked_at FROM app_api_keys WHERE key_hash IS NOT NULL AND revoked_at IS NULL")
    .all<{ id: string; key_hash: string; revoked_at: string | null }>();
  for (const candidate of row.results ?? []) {
    if (await verifyAppKey(presented, candidate.key_hash)) {
      return c.json({ ok: true, data: { valid: true, id: candidate.id } });
    }
  }
  return c.json({ ok: true, data: { valid: false } });
});

/** DELETE /api/app-keys/:id - revokes a key (hash stays for audit; the key stops working). */
appkeys.delete("/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const row = await c.env.DB
    .prepare("SELECT id, name, revoked_at FROM app_api_keys WHERE id = ?")
    .bind(id)
    .first<KeyRow>();
  if (!row) throw new HttpError(404, "app key not found", "NOT_FOUND");
  if (row.revoked_at) {
    return c.json({ ok: true, data: { id, revoked: true, alreadyRevoked: true } });
  }
  const now = nowIso();
  await c.env.DB
    .prepare("UPDATE app_api_keys SET revoked_at = ? WHERE id = ?")
    .bind(now, id)
    .run();
  await c.env.DB
    .prepare("INSERT INTO audit_log (action, detail, created_at) VALUES (?, ?, ?)")
    .bind("appkey.revoke", `key "${row.name}" revoked`, now)
    .run();
  return c.json({ ok: true, data: { id, revoked: true } });
});

export default appkeys;
