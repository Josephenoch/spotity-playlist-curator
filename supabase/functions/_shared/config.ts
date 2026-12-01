import { AppError, ErrorCodes } from "./errors.ts";

/** Scopes this application needs. Order is irrelevant. */
export const SPOTIFY_SCOPES = [
  "user-read-private",
  "user-read-recently-played",
  "playlist-modify-private",
] as const;

export const DEFAULT_TIMEZONE = "Africa/Lagos";
export const TOP_TRACK_LIMIT = 30;
/** Overlap applied to the sync cursor so events near the boundary are re-read. */
export const SYNC_OVERLAP_MS = 2 * 60 * 1000;
/** Refresh access tokens this long before they actually expire. */
export const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;
/** OAuth state lifetime. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;
/** Spotify refresh tokens expire this long after the user authorizes. */
export const REFRESH_TOKEN_LIFETIME_DAYS = 182;
/** Cron schedule for monthly generation (UTC) — keep in sync with the cron migration. */
export const MONTHLY_GENERATION_CRON = { dayOfMonth: 2, hourUtc: 1, minuteUtc: 0 };
export const SYNC_INTERVAL_MINUTES = 30;

export function requireEnv(name: string): string {
  const v = Deno.env.get(name);
  if (!v || v.trim() === "") {
    throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, { missing: name });
  }
  return v.trim();
}

export function optionalEnv(name: string, fallback: string): string {
  const v = Deno.env.get(name);
  return v && v.trim() !== "" ? v.trim() : fallback;
}

export interface SpotifyConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiBase: string;
  accountsBase: string;
}

/**
 * Spotify configuration. API/accounts base URLs default to the official hosts;
 * they are overridable only so automated tests can point at a local mock.
 */
export function getSpotifyConfig(): SpotifyConfig {
  return {
    clientId: requireEnv("SPOTIFY_CLIENT_ID"),
    clientSecret: requireEnv("SPOTIFY_CLIENT_SECRET"),
    redirectUri: requireEnv("SPOTIFY_REDIRECT_URI"),
    apiBase: optionalEnv("SPOTIFY_API_BASE", "https://api.spotify.com/v1").replace(/\/+$/, ""),
    accountsBase: optionalEnv("SPOTIFY_ACCOUNTS_BASE", "https://accounts.spotify.com").replace(/\/+$/, ""),
  };
}

export function getSpotifyApiBase(): string {
  return optionalEnv("SPOTIFY_API_BASE", "https://api.spotify.com/v1").replace(/\/+$/, "");
}

/**
 * Resolve the privileged database key. New Supabase projects inject
 * SUPABASE_SECRET_KEYS (JSON map of named `sb_secret_...` keys); older
 * projects and the local CLI inject SUPABASE_SERVICE_ROLE_KEY.
 */
export function getServiceKey(): string {
  const keysJson = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keysJson) {
    try {
      const parsed = JSON.parse(keysJson) as Record<string, string>;
      const key = parsed["default"] ?? Object.values(parsed)[0];
      if (key) return key;
    } catch {
      // fall through to legacy key
    }
  }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, {
    missing: "SUPABASE_SECRET_KEYS|SUPABASE_SERVICE_ROLE_KEY",
  });
}
