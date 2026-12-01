/**
 * AES-256-GCM encryption for secrets at rest (Spotify tokens).
 *
 * Format: `v1.<base64url(iv)>.<base64url(ciphertext||tag)>`
 * - 96-bit random IV per message (NIST SP 800-38D recommendation).
 * - 128-bit auth tag (WebCrypto default), appended to ciphertext.
 * - Optional additional authenticated data (AAD) binds a ciphertext to its
 *   context (e.g. user id + field), so a ciphertext copied into another row
 *   or column fails to decrypt.
 *
 * The 32-byte key lives only in the TOKEN_ENCRYPTION_KEY Edge Function
 * secret (base64 or base64url encoded). It is never stored in PostgreSQL.
 */
import { AppError, ErrorCodes } from "./errors.ts";

const VERSION = "v1";
const IV_BYTES = 12;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Import a base64/base64url-encoded 32-byte key as an AES-GCM CryptoKey. */
export async function importKey(encodedKey: string): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = base64UrlToBytes(encodedKey.trim());
  } catch {
    throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, {
      reason: "TOKEN_ENCRYPTION_KEY is not valid base64",
    });
  }
  if (raw.length !== 32) {
    throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, {
      reason: "TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes",
    });
  }
  return await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

let cachedKey: { source: string; key: CryptoKey } | null = null;

/** Key from the TOKEN_ENCRYPTION_KEY secret, cached per isolate. */
export async function getEncryptionKey(): Promise<CryptoKey> {
  const source = Deno.env.get("TOKEN_ENCRYPTION_KEY");
  if (!source) {
    throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, {
      missing: "TOKEN_ENCRYPTION_KEY",
    });
  }
  if (cachedKey?.source === source) return cachedKey.key;
  const key = await importKey(source);
  cachedKey = { source, key };
  return key;
}

export async function encrypt(plaintext: string, key: CryptoKey, aad?: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const params: AesGcmParams = { name: "AES-GCM", iv };
  if (aad) params.additionalData = enc.encode(aad);
  const ct = new Uint8Array(await crypto.subtle.encrypt(params, key, enc.encode(plaintext)));
  return `${VERSION}.${bytesToBase64Url(iv)}.${bytesToBase64Url(ct)}`;
}

export async function decrypt(payload: string, key: CryptoKey, aad?: string): Promise<string> {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, "Stored credential has an unsupported format.", 500);
  }
  const iv = base64UrlToBytes(parts[1]);
  const ct = base64UrlToBytes(parts[2]);
  if (iv.length !== IV_BYTES) {
    throw new AppError(ErrorCodes.INTERNAL_ERROR, "Stored credential has an unsupported format.", 500);
  }
  const params: AesGcmParams = { name: "AES-GCM", iv };
  if (aad) params.additionalData = enc.encode(aad);
  try {
    const pt = await crypto.subtle.decrypt(params, key, ct);
    return dec.decode(pt);
  } catch {
    // Wrong key, tampered ciphertext, or mismatched AAD.
    throw new AppError(ErrorCodes.INTERNAL_ERROR, "Stored credential could not be decrypted.", 500);
  }
}

/** Generate a new random 32-byte key, base64url-encoded (for setup scripts). */
export function generateKey(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Constant-time string comparison (prevents timing attacks on secrets). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(input)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
