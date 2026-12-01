/**
 * Encrypted credential storage and automatic access-token refresh.
 */
import { getSpotifyConfig, REFRESH_TOKEN_LIFETIME_DAYS, SpotifyConfig, TOKEN_REFRESH_SKEW_MS } from "./config.ts";
import { Db, dbError, unwrap } from "./database.ts";
import { decrypt, encrypt, getEncryptionKey } from "./encryption.ts";
import { AppError, ErrorCodes, safeErrorMessage } from "./errors.ts";
import { createLogger, Logger } from "./logger.ts";
import { InvalidGrantError, refreshAccessToken, TokenResponse } from "./spotify-oauth.ts";
import { RetryOptions, SpotifyApi } from "./spotify-client.ts";

const aad = (userId: string, field: "access" | "refresh") => `spotify:${userId}:${field}`;

export function needsRefresh(expiresAt: Date, now = new Date(), skewMs = TOKEN_REFRESH_SKEW_MS): boolean {
  return expiresAt.getTime() - now.getTime() <= skewMs;
}

export function refreshTokenExpiresAt(authorizedAt: Date): Date {
  return new Date(authorizedAt.getTime() + REFRESH_TOKEN_LIFETIME_DAYS * 86_400_000);
}

export interface Credentials {
  userId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
  status: string;
}

interface CredentialRow {
  user_id: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  expires_at: string;
  scopes: string[];
  status: string;
}

/** Encrypt and upsert credentials after a successful code exchange. */
export async function saveNewCredentials(
  db: Db,
  userId: string,
  tokens: TokenResponse,
  scopes: string[],
  now = new Date(),
): Promise<void> {
  if (!tokens.refresh_token) {
    throw new AppError(ErrorCodes.SPOTIFY_AUTH_FAILED, "Spotify did not return a refresh token.", 502);
  }
  const key = await getEncryptionKey();
  const { error } = await db.from("spotify_credentials").upsert({
    user_id: userId,
    access_token_encrypted: await encrypt(tokens.access_token, key, aad(userId, "access")),
    refresh_token_encrypted: await encrypt(tokens.refresh_token, key, aad(userId, "refresh")),
    expires_at: new Date(now.getTime() + tokens.expires_in * 1000).toISOString(),
    scopes,
    status: "active",
    authorized_at: now.toISOString(),
    last_refreshed_at: null,
    last_refresh_error: null,
  }, { onConflict: "user_id" });
  if (error) throw dbError("saveNewCredentials", error);
}

export async function loadCredentials(db: Db, userId: string): Promise<Credentials> {
  const row = unwrap<CredentialRow | null>(
    "loadCredentials",
    await db.from("spotify_credentials")
      .select("user_id,access_token_encrypted,refresh_token_encrypted,expires_at,scopes,status")
      .eq("user_id", userId)
      .maybeSingle(),
  );
  if (!row) throw new AppError(ErrorCodes.SPOTIFY_NOT_CONNECTED, "Spotify account is not connected.", 409);
  if (row.status !== "active") {
    throw new AppError(
      ErrorCodes.SPOTIFY_REAUTH_REQUIRED,
      "Spotify authorization is no longer valid. Reconnect your account.",
      409,
    );
  }
  const key = await getEncryptionKey();
  return {
    userId,
    accessToken: await decrypt(row.access_token_encrypted, key, aad(userId, "access")),
    refreshToken: await decrypt(row.refresh_token_encrypted, key, aad(userId, "refresh")),
    expiresAt: new Date(row.expires_at),
    scopes: row.scopes,
    status: row.status,
  };
}

/**
 * Refresh the access token and persist it. Spotify may or may not return a
 * new refresh token; if not, the existing one is kept. On invalid_grant the
 * credentials are marked `reauth_required` so jobs stop retrying.
 */
export async function refreshAndStore(
  db: Db,
  creds: Credentials,
  cfg: SpotifyConfig,
  log: Logger,
  retry?: Partial<RetryOptions>,
  now = () => new Date(),
): Promise<Credentials> {
  log.info("token.refresh_attempt", { user_id: creds.userId });
  let tokens: TokenResponse;
  try {
    tokens = await refreshAccessToken(cfg, creds.refreshToken, retry);
  } catch (err) {
    const message = safeErrorMessage(err);
    const update: Record<string, unknown> = { last_refresh_error: message };
    if (err instanceof InvalidGrantError) update.status = "reauth_required";
    await db.from("spotify_credentials").update(update).eq("user_id", creds.userId);
    log.error("token.refresh_failed", {
      user_id: creds.userId,
      reauth_required: err instanceof InvalidGrantError,
      error: message,
    });
    throw err;
  }
  const key = await getEncryptionKey();
  const t = now();
  const expiresAt = new Date(t.getTime() + tokens.expires_in * 1000);
  const refreshToken = tokens.refresh_token ?? creds.refreshToken;
  const update: Record<string, unknown> = {
    access_token_encrypted: await encrypt(tokens.access_token, key, aad(creds.userId, "access")),
    expires_at: expiresAt.toISOString(),
    last_refreshed_at: t.toISOString(),
    last_refresh_error: null,
  };
  if (tokens.refresh_token) {
    update.refresh_token_encrypted = await encrypt(tokens.refresh_token, key, aad(creds.userId, "refresh"));
  }
  const { error } = await db.from("spotify_credentials").update(update).eq("user_id", creds.userId);
  if (error) throw dbError("refreshAndStore", error);
  log.info("token.refresh_succeeded", { user_id: creds.userId, rotated_refresh_token: !!tokens.refresh_token });
  return { ...creds, accessToken: tokens.access_token, refreshToken, expiresAt };
}

/**
 * Returns `(forceRefresh) => accessToken`, refreshing proactively when the
 * token is within TOKEN_REFRESH_SKEW_MS of expiry.
 */
export function createTokenProvider(
  db: Db,
  userId: string,
  log: Logger,
  opts: { cfg?: SpotifyConfig; retry?: Partial<RetryOptions>; now?: () => Date } = {},
): (forceRefresh: boolean) => Promise<string> {
  let creds: Credentials | null = null;
  const now = opts.now ?? (() => new Date());
  return async (forceRefresh: boolean) => {
    if (!creds) creds = await loadCredentials(db, userId);
    if (forceRefresh || needsRefresh(creds.expiresAt, now())) {
      creds = await refreshAndStore(db, creds, opts.cfg ?? getSpotifyConfig(), log, opts.retry, now);
    }
    return creds.accessToken;
  };
}

/** Convenience: an authenticated SpotifyApi for a user. */
export function spotifyForUser(
  db: Db,
  userId: string,
  log: Logger = createLogger(),
  retry?: Partial<RetryOptions>,
): SpotifyApi {
  return new SpotifyApi(createTokenProvider(db, userId, log, { retry }), log, retry);
}
