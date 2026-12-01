/**
 * Spotify Authorization Code Flow (server-side, confidential client).
 *
 * State: 32 random bytes (base64url, 43 chars). Only its SHA-256 hash is
 * stored, with a short expiry, and it is consumed atomically (single use).
 */
import { OAUTH_STATE_TTL_SECONDS, SPOTIFY_SCOPES, SpotifyConfig } from "./config.ts";
import { Db, rpc } from "./database.ts";
import { bytesToBase64Url, sha256Hex } from "./encryption.ts";
import { AppError, ErrorCodes, SpotifyApiError } from "./errors.ts";
import { fetchWithRetry, RetryOptions } from "./spotify-client.ts";

const STATE_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateState(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function isWellFormedState(state: unknown): state is string {
  return typeof state === "string" && STATE_RE.test(state);
}

export function buildAuthorizeUrl(cfg: SpotifyConfig, state: string): string {
  const u = new URL(`${cfg.accountsBase}/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("scope", SPOTIFY_SCOPES.join(" "));
  u.searchParams.set("redirect_uri", cfg.redirectUri);
  u.searchParams.set("state", state);
  // Always show the consent dialog so scope changes are re-approved.
  u.searchParams.set("show_dialog", "true");
  return u.toString();
}

/** Create and persist a new state. Returns the raw state (never stored). */
export async function createOAuthState(db: Db): Promise<{ state: string; expiresAt: Date }> {
  const state = generateState();
  const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_SECONDS * 1000);
  const { error } = await db.from("oauth_states").insert({
    state_hash: await sha256Hex(state),
    expires_at: expiresAt.toISOString(),
  });
  if (error) {
    throw new AppError(ErrorCodes.DATABASE_ERROR, "A database error occurred.", 500, { pg_message: error.message });
  }
  return { state, expiresAt };
}

/** Atomically consume a state. Returns true only for an unexpired, unused state. */
export async function consumeOAuthState(db: Db, state: unknown): Promise<boolean> {
  if (!isWellFormedState(state)) return false;
  return await rpc<boolean>(db, "consume_oauth_state", { p_state_hash: await sha256Hex(state) });
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  scope?: string;
  expires_in: number;
  refresh_token?: string;
}

function basicAuth(cfg: SpotifyConfig): string {
  return "Basic " + btoa(`${cfg.clientId}:${cfg.clientSecret}`);
}

/** Error raised when Spotify rejects a refresh token / code (invalid_grant). */
export class InvalidGrantError extends AppError {
  constructor() {
    super(ErrorCodes.SPOTIFY_REAUTH_REQUIRED, "Spotify authorization is no longer valid. Reconnect your account.", 401);
    this.name = "InvalidGrantError";
  }
}

async function tokenRequest(
  cfg: SpotifyConfig,
  params: Record<string, string>,
  retry?: Partial<RetryOptions>,
): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchWithRetry(`${cfg.accountsBase}/api/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basicAuth(cfg) },
      body: new URLSearchParams(params).toString(),
    }, retry);
  } catch (err) {
    // 400 invalid_grant => token/code revoked, expired or already used.
    if (err instanceof SpotifyApiError && err.httpStatus === 400 && /invalid_grant|Invalid refresh token|Invalid authorization code|expired/i.test(err.message)) {
      throw new InvalidGrantError();
    }
    if (err instanceof SpotifyApiError && (err.httpStatus === 400 || err.httpStatus === 401)) {
      throw new AppError(ErrorCodes.SPOTIFY_AUTH_FAILED, "Spotify authentication failed.", 502, {
        spotify_status: err.httpStatus,
      });
    }
    throw err;
  }
  const body = await res.json() as TokenResponse;
  if (!body?.access_token || typeof body.expires_in !== "number") {
    throw new AppError(ErrorCodes.SPOTIFY_AUTH_FAILED, "Spotify authentication failed.", 502);
  }
  return body;
}

export function exchangeCode(cfg: SpotifyConfig, code: string, retry?: Partial<RetryOptions>): Promise<TokenResponse> {
  return tokenRequest(cfg, { grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri }, retry);
}

export function refreshAccessToken(
  cfg: SpotifyConfig,
  refreshToken: string,
  retry?: Partial<RetryOptions>,
): Promise<TokenResponse> {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, retry);
}

export function parseScopes(scope: string | undefined): string[] {
  return (scope ?? "").split(/\s+/).filter(Boolean).sort();
}

export function missingScopes(granted: string[]): string[] {
  return SPOTIFY_SCOPES.filter((s) => !granted.includes(s));
}
