/**
 * AES-256-GCM credential sealing (Web Crypto, works identically in workerd and Node 20+).
 *
 * Storage format of `credentialsCipher`:
 *   v1.<iv-b64>.<ciphertext-with-gcm-tag-b64>
 *
 * The master key comes from the FTD_MASTER_KEY secret (base64, 32 bytes).
 * Rotating the key means re-sealing every row; `isSealed()` tells old/new apart.
 */

const PREFIX = "v1";
const ALG = "AES-GCM"; // Web Crypto name; the "256" part is implied by the 32-byte raw key
const IV_BYTES = 12;

export class CryptoError extends Error {
  code = "CRYPTO_ERROR";
}

function b64encode(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of u8) binary += String.fromCharCode(b);
  return btoa(binary);
}

function b64decode(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function deriveKey(masterKeyB64: string): Promise<CryptoKey> {
  if (!masterKeyB64) {
    throw new CryptoError("FTD_MASTER_KEY is not set; cannot seal credentials");
  }
  const raw = b64decode(masterKeyB64);
  if (raw.length !== 32) {
    throw new CryptoError(`FTD_MASTER_KEY must decode to 32 bytes, got ${raw.length}`);
  }
  const key = await crypto.subtle.importKey(
    "raw",
    raw as unknown as BufferSource,
    // Web Crypto imports AES keys as "AES-GCM"; the 256 length comes from the 32-byte raw key
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
  return key as CryptoKey;
}

export function isSealed(cipher: string): boolean {
  return cipher.startsWith(`${PREFIX}.`);
}

export async function sealCredentials(
  credentials: Record<string, string>,
  masterKeyB64: string,
): Promise<string> {
  const key = await deriveKey(masterKeyB64);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = new TextEncoder().encode(JSON.stringify(credentials));
  const sealed = await crypto.subtle.encrypt({ name: ALG, iv }, key, plaintext);
  return `${PREFIX}.${b64encode(iv)}.${b64encode(sealed)}`;
}

export async function openCredentials(
  cipher: string,
  masterKeyB64: string,
): Promise<Record<string, string>> {
  const [version, ivB64, dataB64] = cipher.split(".");
  if (version !== PREFIX || !ivB64 || !dataB64) {
    throw new CryptoError("malformed credentials cipher");
  }
  const key = await deriveKey(masterKeyB64);
  const iv = b64decode(ivB64);
  const plaintext = await crypto.subtle.decrypt(
    { name: ALG, iv: iv as unknown as BufferSource },
    key,
    b64decode(dataB64) as unknown as BufferSource,
  );
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

/** `my-secret-key-1234` -> `****1234`; short values collapse to `****`. */
export function maskSecret(value: string, visibleTail = 4): string {
  if (value.length <= visibleTail) return "****";
  return `****${value.slice(-visibleTail)}`;
}
