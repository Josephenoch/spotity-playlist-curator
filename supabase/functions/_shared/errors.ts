/**
 * Typed application error. `code` is a stable machine-readable identifier,
 * `message` is safe to return to API callers (never include secrets in it),
 * and `status` is the HTTP status to respond with.
 */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 500,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const ErrorCodes = {
  BAD_REQUEST: "BAD_REQUEST",
  VALIDATION_FAILED: "VALIDATION_FAILED",
  METHOD_NOT_ALLOWED: "METHOD_NOT_ALLOWED",
  UNAUTHORIZED: "UNAUTHORIZED",
  RATE_LIMITED: "RATE_LIMITED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  CONFIG_ERROR: "CONFIG_ERROR",
  DATABASE_ERROR: "DATABASE_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NO_CONNECTED_USER: "NO_CONNECTED_USER",
  USER_ID_REQUIRED: "USER_ID_REQUIRED",
  OAUTH_STATE_INVALID: "OAUTH_STATE_INVALID",
  SPOTIFY_AUTH_DENIED: "SPOTIFY_AUTH_DENIED",
  SPOTIFY_AUTH_FAILED: "SPOTIFY_AUTH_FAILED",
  SPOTIFY_SCOPES_MISSING: "SPOTIFY_SCOPES_MISSING",
  SPOTIFY_REAUTH_REQUIRED: "SPOTIFY_REAUTH_REQUIRED",
  SPOTIFY_NOT_CONNECTED: "SPOTIFY_NOT_CONNECTED",
  SPOTIFY_RATE_LIMITED: "SPOTIFY_RATE_LIMITED",
  SPOTIFY_API_ERROR: "SPOTIFY_API_ERROR",
  SPOTIFY_UNAVAILABLE: "SPOTIFY_UNAVAILABLE",
  SYNC_IN_PROGRESS: "SYNC_IN_PROGRESS",
  GENERATION_IN_PROGRESS: "GENERATION_IN_PROGRESS",
  MONTH_NOT_COMPLETE: "MONTH_NOT_COMPLETE",
} as const;

/** Spotify Web API error with status + (sanitised) Spotify message. */
export class SpotifyApiError extends AppError {
  constructor(
    public readonly httpStatus: number,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    const code = httpStatus === 429
      ? ErrorCodes.SPOTIFY_RATE_LIMITED
      : httpStatus >= 500
      ? ErrorCodes.SPOTIFY_UNAVAILABLE
      : ErrorCodes.SPOTIFY_API_ERROR;
    super(code, message, httpStatus === 429 ? 503 : 502, { spotify_status: httpStatus });
    this.name = "SpotifyApiError";
  }
}

/** Convert any thrown value into a short, credential-free message for persistence. */
export function safeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactString(raw).slice(0, 500);
}

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /Basic\s+[A-Za-z0-9+/=]+/gi,
  /(access_token|refresh_token|client_secret|code|apikey|api_key)=([^&\s"]+)/gi,
  /sb_secret_[A-Za-z0-9_-]+/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, // JWTs
];

export function redactString(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_m, k?: string) => (typeof k === "string" && k.length < 20 ? `${k}=[REDACTED]` : "[REDACTED]"));
  }
  return out;
}
