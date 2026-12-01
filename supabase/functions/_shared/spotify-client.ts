/**
 * Thin Spotify Web API client: retries (429 Retry-After + exponential backoff
 * for 5xx / network errors), timeouts, safe pagination, typed helpers.
 * All Spotify HTTP calls in the app go through `spotifyRequest`.
 */
import { getSpotifyApiBase } from "./config.ts";
import { AppError, ErrorCodes, SpotifyApiError } from "./errors.ts";
import { createLogger, Logger } from "./logger.ts";

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** If Spotify asks us to wait longer than this, fail fast instead. */
  maxRetryAfterSeconds: number;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

export const defaultRetryOptions: RetryOptions = {
  maxRetries: 4,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterSeconds: 30,
  timeoutMs: 15_000,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export function backoffDelay(attempt: number, opts: Pick<RetryOptions, "baseDelayMs" | "maxDelayMs">): number {
  const exp = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
  // Full jitter between 50% and 100% of the exponential delay.
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

/** Parse Retry-After (seconds or HTTP-date). */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - now) / 1000));
  return undefined;
}

async function spotifyErrorMessage(res: Response): Promise<string> {
  try {
    const body = await res.json();
    const msg = body?.error?.message ?? body?.error_description ?? body?.error;
    if (typeof msg === "string") return `Spotify API error (${res.status}): ${msg.slice(0, 200)}`;
  } catch {
    // ignore non-JSON bodies
  }
  return `Spotify API error (${res.status}).`;
}

export interface RequestInitLite {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
}

/**
 * Perform an HTTP request with retry semantics. Returns the successful
 * Response; throws SpotifyApiError for non-retryable or exhausted failures.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInitLite,
  opts: Partial<RetryOptions> = {},
  log: Logger = createLogger({ component: "spotify-client" }),
): Promise<Response> {
  const o = { ...defaultRetryOptions, ...opts };
  const path = safePath(url);
  for (let attempt = 0;; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(o.timeoutMs) });
    } catch (err) {
      if (attempt >= o.maxRetries) {
        log.error("spotify.network_error", { path, attempt, error: err });
        throw new AppError(ErrorCodes.SPOTIFY_UNAVAILABLE, "Spotify could not be reached.", 502);
      }
      const delay = backoffDelay(attempt, o);
      log.warn("spotify.network_retry", { path, attempt, delay_ms: delay, error: err });
      await o.sleep(delay);
      continue;
    }

    if (res.status === 429) {
      const retryAfter = parseRetryAfter(res.headers.get("Retry-After"));
      await res.body?.cancel();
      log.warn("spotify.rate_limited", { path, attempt, retry_after_s: retryAfter });
      if (attempt >= o.maxRetries || (retryAfter !== undefined && retryAfter > o.maxRetryAfterSeconds)) {
        const err = new SpotifyApiError(429, "Spotify rate limit exceeded. Try again later.", retryAfter);
        (err.details as Record<string, unknown>).retry_after = retryAfter ?? 60;
        throw err;
      }
      const delay = retryAfter !== undefined ? retryAfter * 1000 + 250 : backoffDelay(attempt, o);
      await o.sleep(delay);
      continue;
    }

    if (res.status >= 500 && attempt < o.maxRetries) {
      await res.body?.cancel();
      const delay = backoffDelay(attempt, o);
      log.warn("spotify.server_error_retry", { path, status: res.status, attempt, delay_ms: delay });
      await o.sleep(delay);
      continue;
    }

    if (!res.ok) {
      throw new SpotifyApiError(res.status, await spotifyErrorMessage(res));
    }
    return res;
  }
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "[invalid-url]";
  }
}

// ---------------------------------------------------------------------------
// Spotify object types (only the fields we use)
// ---------------------------------------------------------------------------

export interface SpotifyArtist {
  id: string | null;
  name: string;
}
export interface SpotifyTrack {
  id: string | null;
  uri: string;
  name: string;
  type?: string;
  is_local?: boolean;
  duration_ms: number;
  artists: SpotifyArtist[];
  album?: { name?: string; images?: { url: string; width?: number | null; height?: number | null }[] };
}
export interface PlayHistoryItem {
  track: SpotifyTrack | null;
  played_at: string;
  context?: { uri?: string; type?: string } | null;
}
export interface RecentlyPlayedPage {
  items: PlayHistoryItem[];
  next: string | null;
  cursors?: { after?: string; before?: string } | null;
  limit?: number;
}
export interface SpotifyUser {
  id: string;
  display_name: string | null;
}
export interface SpotifyPlaylist {
  id: string;
  name: string;
  description: string | null;
  snapshot_id: string;
  public: boolean | null;
  owner: { id: string };
  external_urls?: { spotify?: string };
}
interface Paging<T> {
  items: T[];
  next: string | null;
}

/**
 * Authenticated API caller. `getToken(force)` returns a valid access token;
 * on a 401 the call is retried once with a force-refreshed token.
 */
export class SpotifyApi {
  readonly apiBase: string;
  constructor(
    private readonly getToken: (forceRefresh: boolean) => Promise<string>,
    private readonly log: Logger = createLogger({ component: "spotify-api" }),
    private readonly retry: Partial<RetryOptions> = {},
    apiBase = getSpotifyApiBase(),
  ) {
    this.apiBase = apiBase;
  }

  /** Only allow absolute URLs that point at the configured Spotify API host. */
  resolveUrl(pathOrUrl: string): string {
    if (pathOrUrl.startsWith("/")) return this.apiBase + pathOrUrl;
    const u = new URL(pathOrUrl);
    const base = new URL(this.apiBase);
    if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname)) {
      // Never send the bearer token to an unexpected host (e.g. a crafted `next` link).
      throw new AppError(ErrorCodes.SPOTIFY_API_ERROR, "Spotify returned an unexpected pagination URL.", 502);
    }
    return u.toString();
  }

  async request<T>(method: string, pathOrUrl: string, body?: unknown): Promise<T> {
    const url = this.resolveUrl(pathOrUrl);
    for (let authAttempt = 0;; authAttempt++) {
      const token = await this.getToken(authAttempt > 0);
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      try {
        const res = await fetchWithRetry(
          url,
          { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
          this.retry,
          this.log,
        );
        if (res.status === 204) return undefined as T;
        const text = await res.text();
        return (text ? JSON.parse(text) : undefined) as T;
      } catch (err) {
        if (err instanceof SpotifyApiError && err.httpStatus === 401 && authAttempt === 0) {
          this.log.warn("spotify.unauthorized_retry", { path: safePath(url) });
          continue;
        }
        throw err;
      }
    }
  }

  getMe(): Promise<SpotifyUser> {
    return this.request<SpotifyUser>("GET", "/me");
  }

  getRecentlyPlayedPage(urlOrPath: string): Promise<RecentlyPlayedPage> {
    return this.request<RecentlyPlayedPage>("GET", urlOrPath);
  }

  createPlaylist(name: string, description: string, isPublic = false): Promise<SpotifyPlaylist> {
    return this.request<SpotifyPlaylist>("POST", "/me/playlists", {
      name,
      description,
      public: isPublic,
      collaborative: false,
    });
  }

  /** Append items (max 100 per call) — POST /playlists/{id}/items. */
  async addPlaylistItems(playlistId: string, uris: string[]): Promise<string> {
    let snapshot = "";
    for (let i = 0; i < uris.length; i += 100) {
      const res = await this.request<{ snapshot_id: string }>(
        "POST",
        `/playlists/${encodeURIComponent(playlistId)}/items`,
        { uris: uris.slice(i, i + 100) },
      );
      snapshot = res.snapshot_id;
    }
    return snapshot;
  }

  /** Replace all items (idempotent) — PUT /playlists/{id}/items. Max 100. */
  async replacePlaylistItems(playlistId: string, uris: string[]): Promise<string> {
    if (uris.length > 100) throw new AppError(ErrorCodes.BAD_REQUEST, "Cannot replace more than 100 items.", 400);
    const res = await this.request<{ snapshot_id: string }>(
      "PUT",
      `/playlists/${encodeURIComponent(playlistId)}/items`,
      { uris },
    );
    return res.snapshot_id;
  }

  /** Iterate the current user's playlists (GET /me/playlists), bounded. */
  async findOwnPlaylist(
    predicate: (p: SpotifyPlaylist) => boolean,
    maxPages = 20,
  ): Promise<SpotifyPlaylist | null> {
    let next: string | null = "/me/playlists?limit=50";
    for (let page = 0; next && page < maxPages; page++) {
      const res: Paging<SpotifyPlaylist | null> = await this.request("GET", next);
      for (const p of res.items) if (p && predicate(p)) return p;
      next = res.next;
    }
    return null;
  }
}
