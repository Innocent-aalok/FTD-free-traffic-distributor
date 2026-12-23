import type { Env } from "../db/index.js";
import { HttpError } from "../lib/auth.js";
import { openCredentials } from "../lib/crypto.js";

/**
 * Decrypting stored provider connections for the engines (Auto-Shield, DNS
 * switcher, usage adapters). Opened secrets live only for the duration of one
 * operation and are never logged or returned.
 */
export type OpenedConnection = {
  id: string;
  providerId: string;
  credentials: Record<string, string>;
};

export async function openConnection(env: Env, connectionId: string): Promise<OpenedConnection> {
  const row = await env.DB
    .prepare("SELECT id, provider_id, credentials_cipher, enabled FROM provider_connections WHERE id = ?")
    .bind(connectionId)
    .first<{ id: string; provider_id: string; credentials_cipher: string; enabled: number }>();
  if (!row) {
    throw new HttpError(404, `provider connection not found: ${connectionId}`, "CONNECTION_NOT_FOUND");
  }
  if (row.enabled !== 1) {
    throw new HttpError(409, `provider connection ${connectionId} is disabled`, "CONNECTION_DISABLED");
  }
  let credentials: Record<string, string>;
  try {
    credentials = await openCredentials(row.credentials_cipher, env.FTD_MASTER_KEY);
  } catch {
    throw new HttpError(500, "could not decrypt the provider connection (was FTD_MASTER_KEY rotated?)", "DECRYPT_FAILED");
  }
  return { id: row.id, providerId: row.provider_id, credentials };
}

export type CloudflareAuth = { token: string; accountId: string | null };

/**
 * The Cloudflare account used for zone/DNS edits. FTD stores it as a
 * `cloudflare_pages` connection, whose sealed credentials hold the account id and
 * an API token with Pages, Zone Settings, Cache Rules, Rate Limiting and DNS rights.
 */
export async function openCloudflareConnection(env: Env, connectionId: string): Promise<CloudflareAuth> {
  const connection = await openConnection(env, connectionId);
  if (connection.providerId !== "cloudflare_pages") {
    throw new HttpError(
      400,
      "this operation needs a Cloudflare Pages connection (it stores the Cloudflare account id and API token)",
      "NOT_A_CLOUDFLARE_CONNECTION",
    );
  }
  const token = connection.credentials.api_token;
  if (!token) {
    throw new HttpError(400, "the Cloudflare connection has no api_token", "MISSING_CLOUDFLARE_TOKEN");
  }
  return { token, accountId: connection.credentials.account_id ?? null };
}
