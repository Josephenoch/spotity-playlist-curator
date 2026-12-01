/**
 * Listening-history collector.
 *
 * 1. start_sync_run  — take the per-user lease lock, open a sync_runs row,
 *                      read the checkpoint (newest stored played_at).
 * 2. Fetch every page of /me/player/recently-played?after=<checkpoint − 2 min>.
 *    Any failed page aborts the run (nothing is written).
 * 3. complete_sync_run — one transaction: upsert tracks, insert events
 *    (duplicates dropped by the unique constraint), advance checkpoint,
 *    close the run, release the lock.
 * On error: fail_sync_run records the failure; checkpoint is unchanged.
 */
import { SYNC_OVERLAP_MS } from "./config.ts";
import { AppUser, Db, rpc } from "./database.ts";
import { AppError, ErrorCodes, safeErrorMessage } from "./errors.ts";
import { Logger } from "./logger.ts";
import { PlayHistoryItem, SpotifyApi } from "./spotify-client.ts";

export const RECENTLY_PLAYED_LIMIT = 50;
export const MAX_PAGES_PER_RUN = 20;
export const SYNC_LOCK_TTL_SECONDS = 300;

export type SyncTrigger = "cron" | "manual" | "oauth_callback";

export interface NormalizedTrack {
  spotify_track_id: string;
  spotify_uri: string;
  name: string;
  artists: string[];
  artist_ids: (string | null)[];
  album_name: string | null;
  album_image_url: string | null;
  duration_ms: number | null;
}

export interface NormalizedEvent {
  spotify_track_id: string;
  played_at: string; // ISO-8601 UTC, millisecond precision
  context_uri: string | null;
}

export interface NormalizeResult {
  tracks: NormalizedTrack[];
  events: NormalizedEvent[];
  skipped: number;
  duplicates: number;
}

const TRACK_ID_RE = /^[A-Za-z0-9]{1,64}$/;

/**
 * Convert Spotify play-history items into DB rows. Skips local files,
 * episodes, items without an id or with an invalid timestamp. Duplicate
 * (track, played_at) pairs within the batch are collapsed.
 */
export function normalizeRecentlyPlayed(items: PlayHistoryItem[]): NormalizeResult {
  const tracks = new Map<string, NormalizedTrack>();
  const events = new Map<string, NormalizedEvent>();
  let skipped = 0;
  let duplicates = 0;
  for (const item of items) {
    const t = item?.track;
    if (!t || t.is_local || (t.type && t.type !== "track") || !t.id || !TRACK_ID_RE.test(t.id)) {
      skipped++;
      continue;
    }
    const playedMs = Date.parse(item.played_at);
    if (!item.played_at || Number.isNaN(playedMs)) {
      skipped++;
      continue;
    }
    const playedAt = new Date(playedMs).toISOString();
    const key = `${t.id}|${playedAt}`;
    if (events.has(key)) {
      duplicates++;
      continue;
    }
    events.set(key, {
      spotify_track_id: t.id,
      played_at: playedAt,
      context_uri: item.context?.uri ?? null,
    });
    if (!tracks.has(t.id)) {
      tracks.set(t.id, {
        spotify_track_id: t.id,
        spotify_uri: t.uri && t.uri.startsWith("spotify:track:") ? t.uri : `spotify:track:${t.id}`,
        name: t.name ?? "(unknown)",
        artists: (t.artists ?? []).map((a) => a.name),
        artist_ids: (t.artists ?? []).map((a) => a.id ?? null),
        album_name: t.album?.name ?? null,
        album_image_url: t.album?.images?.[0]?.url ?? null,
        duration_ms: typeof t.duration_ms === "number" ? t.duration_ms : null,
      });
    }
  }
  return { tracks: [...tracks.values()], events: [...events.values()], skipped, duplicates };
}

export interface CollectResult {
  items: PlayHistoryItem[];
  pages: number;
  truncated: boolean;
  gapSuspected: boolean;
}

/**
 * Fetch all pages after the checkpoint (minus overlap). Throws on any page
 * failure so the caller never advances the checkpoint on partial data.
 */
export async function collectRecentlyPlayed(
  api: SpotifyApi,
  checkpoint: Date | null,
  opts: { maxPages?: number; overlapMs?: number } = {},
): Promise<CollectResult> {
  const maxPages = opts.maxPages ?? MAX_PAGES_PER_RUN;
  const overlap = opts.overlapMs ?? SYNC_OVERLAP_MS;
  const lowerBound = checkpoint ? checkpoint.getTime() - overlap : null;

  let url: string | null = `/me/player/recently-played?limit=${RECENTLY_PLAYED_LIMIT}` +
    (lowerBound !== null ? `&after=${Math.max(0, lowerBound)}` : "");
  const seen = new Set<string>();
  const items: PlayHistoryItem[] = [];
  let pages = 0;
  let truncated = false;

  while (url) {
    if (pages >= maxPages) {
      truncated = true;
      break;
    }
    if (seen.has(url)) break; // defensive: never loop on a repeated cursor
    seen.add(url);
    const page = await api.getRecentlyPlayedPage(url);
    pages++;
    const pageItems = Array.isArray(page?.items) ? page.items : [];
    items.push(...pageItems);
    if (pageItems.length === 0 || !page.next) break;
    url = page.next;
  }

  return { items, pages, truncated, gapSuspected: detectGap(items, checkpoint, truncated) };
}

/**
 * Heuristic gap detection. Continuity is proven when the response reaches
 * back to (overlaps) the previous checkpoint, or when Spotify returned fewer
 * items than its maximum (i.e. it returned everything after the cursor). If
 * we got a full window of items, none of which reaches the checkpoint, plays
 * may have been lost between the two syncs.
 */
export function detectGap(items: PlayHistoryItem[], checkpoint: Date | null, truncated: boolean): boolean {
  if (!checkpoint) return false; // first sync: no previous window to compare
  if (truncated) return true;
  if (items.length < RECENTLY_PLAYED_LIMIT) return false;
  const cp = checkpoint.getTime();
  const reachesCheckpoint = items.some((i) => Date.parse(i.played_at) <= cp);
  return !reachesCheckpoint;
}

export interface SyncResult {
  user_id: string;
  status: "succeeded" | "skipped" | "failed";
  run_id: string | null;
  events_found: number;
  events_inserted: number;
  duplicates_ignored: number;
  pages_fetched: number;
  gap_suspected: boolean;
  checkpoint_after: string | null;
  error?: { code: string; message: string };
}

interface StartRow {
  run_id: string | null;
  acquired: boolean;
  checkpoint: string | null;
}
interface CompleteRow {
  events_found: number;
  events_inserted: number;
  checkpoint_after: string | null;
}

export async function runSync(
  db: Db,
  user: Pick<AppUser, "id">,
  trigger: SyncTrigger,
  api: SpotifyApi,
  log: Logger,
): Promise<SyncResult> {
  const base = {
    user_id: user.id,
    events_found: 0,
    events_inserted: 0,
    duplicates_ignored: 0,
    pages_fetched: 0,
    gap_suspected: false,
    checkpoint_after: null,
  };

  const [start] = await rpc<StartRow[]>(db, "start_sync_run", {
    p_user_id: user.id,
    p_trigger: trigger,
    p_lock_ttl_seconds: SYNC_LOCK_TTL_SECONDS,
  });
  if (!start?.acquired || !start.run_id) {
    log.warn("sync.skipped_concurrent", { user_id: user.id, trigger });
    return {
      ...base,
      status: "skipped",
      run_id: null,
      error: { code: ErrorCodes.SYNC_IN_PROGRESS, message: "Another synchronization is already running." },
    };
  }
  const runId = start.run_id;
  const checkpoint = start.checkpoint ? new Date(start.checkpoint) : null;
  const rlog = log.child({ user_id: user.id, run_id: runId, trigger });
  rlog.info("sync.started", { checkpoint: start.checkpoint });

  try {
    const collected = await collectRecentlyPlayed(api, checkpoint);
    const norm = normalizeRecentlyPlayed(collected.items);
    rlog.info("sync.fetched", {
      pages: collected.pages,
      items_retrieved: collected.items.length,
      events_normalized: norm.events.length,
      skipped_items: norm.skipped,
      in_batch_duplicates: norm.duplicates,
      truncated: collected.truncated,
    });

    const [done] = await rpc<CompleteRow[]>(db, "complete_sync_run", {
      p_run_id: runId,
      p_tracks: norm.tracks,
      p_events: norm.events,
      p_pages_fetched: collected.pages,
      p_gap_suspected: collected.gapSuspected,
    });

    const duplicatesIgnored = done.events_found - done.events_inserted + norm.duplicates;
    if (collected.gapSuspected) {
      rlog.warn("sync.gap_suspected", { checkpoint: start.checkpoint, items: collected.items.length });
    }
    rlog.info("sync.succeeded", {
      events_found: done.events_found,
      events_inserted: done.events_inserted,
      duplicates_ignored: duplicatesIgnored,
      checkpoint_after: done.checkpoint_after,
    });
    return {
      ...base,
      status: "succeeded",
      run_id: runId,
      events_found: done.events_found,
      events_inserted: done.events_inserted,
      duplicates_ignored: duplicatesIgnored,
      pages_fetched: collected.pages,
      gap_suspected: collected.gapSuspected,
      checkpoint_after: done.checkpoint_after,
    };
  } catch (err) {
    const code = err instanceof AppError ? err.code : ErrorCodes.INTERNAL_ERROR;
    const message = safeErrorMessage(err);
    rlog.error("sync.failed", { code, error: message, details: err instanceof AppError ? err.details : undefined });
    try {
      await rpc(db, "fail_sync_run", { p_run_id: runId, p_error_code: code, p_error_message: message });
    } catch (recordErr) {
      rlog.error("sync.failure_record_failed", { error: recordErr });
    }
    return {
      ...base,
      status: "failed",
      run_id: runId,
      error: {
        code,
        message: err instanceof AppError ? err.message : "Synchronization failed.",
      },
    };
  }
}
