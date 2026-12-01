/**
 * Monthly playlist generation with safe recovery.
 *
 * Idempotency / recovery rules:
 *  - claim_monthly_playlist() guarantees one worker per (user, month) and
 *    returns early if the month is already completed.
 *  - The Spotify playlist id is persisted immediately after creation, before
 *    items are added. A retry with a stored id never creates a new playlist;
 *    it replaces the items (PUT is idempotent).
 *  - If Spotify created the playlist but persisting the id failed, the retry
 *    first searches the user's playlists for one with the exact generated
 *    name + description owned by the user and adopts it.
 *  - If a stored playlist was deleted in Spotify (404), a new one is created.
 *  - Empty months are recorded as completed with skip_reason and no playlist.
 */
import { TOP_TRACK_LIMIT } from "./config.ts";
import { AppUser, Db, dbError, rpc } from "./database.ts";
import { playlistDescription, playlistName, YearMonth } from "./dates.ts";
import { AppError, ErrorCodes, safeErrorMessage, SpotifyApiError } from "./errors.ts";
import { Logger } from "./logger.ts";
import { SpotifyApi, SpotifyPlaylist } from "./spotify-client.ts";

export const GENERATION_LEASE_SECONDS = 300;
const TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]{22}$/;

export interface TopTrackRow {
  rank: number;
  spotify_track_id: string;
  spotify_uri: string;
  name: string;
  artists: string[];
  album_name: string | null;
  album_image_url: string | null;
  duration_ms: number | null;
  play_count: number;
  last_played_at: string;
}

interface MonthlyPlaylistRow {
  id: string;
  status: string;
  spotify_playlist_id: string | null;
  attempts: number;
}

export type GenerationStatus =
  | "completed"
  | "already_completed"
  | "in_progress"
  | "skipped_empty"
  | "failed";

export interface GenerationResult {
  user_id: string;
  year: number;
  month: number;
  status: GenerationStatus;
  playlist_name: string;
  spotify_playlist_id: string | null;
  spotify_playlist_url: string | null;
  snapshot_id: string | null;
  total_tracks: number;
  skipped_uris: string[];
  recovered_existing_playlist: boolean;
  error?: { code: string; message: string };
}

/** Ranked rows → ordered, de-duplicated, valid track URIs (max `limit`). */
export function selectPlaylistUris(rows: TopTrackRow[], limit = TOP_TRACK_LIMIT): string[] {
  const sorted = [...rows].sort((a, b) => a.rank - b.rank);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of sorted) {
    if (out.length >= limit) break;
    if (!r.spotify_uri || !TRACK_URI_RE.test(r.spotify_uri) || seen.has(r.spotify_uri)) continue;
    seen.add(r.spotify_uri);
    out.push(r.spotify_uri);
  }
  return out;
}

export function isGeneratedPlaylist(p: SpotifyPlaylist, ym: YearMonth, spotifyUserId: string): boolean {
  const desc = (p.description ?? "").replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&").trim();
  return p.name === playlistName(ym) && p.owner?.id === spotifyUserId && desc === playlistDescription(ym);
}

async function updateRow(db: Db, id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await db.from("monthly_playlists").update(patch).eq("id", id);
  if (error) throw dbError("monthly_playlists.update", error);
}

/**
 * Write items. Fresh playlists use POST (append); existing/recovered ones use
 * PUT (replace) so retries never duplicate items. If Spotify rejects the
 * batch (400, e.g. an unavailable track), fall back to adding one at a time
 * and skip the rejected URIs.
 */
async function writeItems(
  api: SpotifyApi,
  playlistId: string,
  uris: string[],
  mode: "append" | "replace",
  log: Logger,
): Promise<{ snapshot: string; added: string[]; skipped: string[] }> {
  try {
    const snapshot = mode === "append"
      ? await api.addPlaylistItems(playlistId, uris)
      : await api.replacePlaylistItems(playlistId, uris);
    return { snapshot, added: uris, skipped: [] };
  } catch (err) {
    if (!(err instanceof SpotifyApiError) || err.httpStatus !== 400) throw err;
    log.warn("playlist.batch_rejected_fallback", { playlist_id: playlistId, count: uris.length });
  }
  let snapshot = await api.replacePlaylistItems(playlistId, []);
  const added: string[] = [];
  const skipped: string[] = [];
  for (const uri of uris) {
    try {
      snapshot = await api.addPlaylistItems(playlistId, [uri]);
      added.push(uri);
    } catch (err) {
      if (err instanceof SpotifyApiError && err.httpStatus === 400) {
        skipped.push(uri);
        continue;
      }
      throw err;
    }
  }
  if (skipped.length) log.warn("playlist.tracks_skipped", { playlist_id: playlistId, skipped });
  return { snapshot, added, skipped };
}

export async function generateMonthlyPlaylist(
  db: Db,
  user: Pick<AppUser, "id" | "spotify_user_id">,
  ym: YearMonth,
  api: SpotifyApi,
  log: Logger,
  opts: { force?: boolean } = {},
): Promise<GenerationResult> {
  const name = playlistName(ym);
  const description = playlistDescription(ym);
  const glog = log.child({ user_id: user.id, year: ym.year, month: ym.month });
  const result: GenerationResult = {
    user_id: user.id,
    year: ym.year,
    month: ym.month,
    status: "failed",
    playlist_name: name,
    spotify_playlist_id: null,
    spotify_playlist_url: null,
    snapshot_id: null,
    total_tracks: 0,
    skipped_uris: [],
    recovered_existing_playlist: false,
  };

  const [claim] = await rpc<{ claim_result: string; row_data: MonthlyPlaylistRow & Record<string, unknown> }[]>(
    db,
    "claim_monthly_playlist",
    {
      p_user_id: user.id,
      p_year: ym.year,
      p_month: ym.month,
      p_playlist_name: name,
      p_lease_seconds: GENERATION_LEASE_SECONDS,
      p_force: opts.force ?? false,
    },
  );
  const row = claim.row_data;
  result.spotify_playlist_id = row.spotify_playlist_id;
  result.total_tracks = (row.total_tracks as number) ?? 0;
  result.snapshot_id = (row.snapshot_id as string) ?? null;
  result.spotify_playlist_url = (row.spotify_playlist_url as string) ?? null;

  if (claim.claim_result === "already_completed") {
    glog.info("playlist.already_completed", { playlist_id: row.spotify_playlist_id });
    return { ...result, status: "already_completed" };
  }
  if (claim.claim_result === "in_progress") {
    glog.warn("playlist.in_progress_elsewhere");
    return {
      ...result,
      status: "in_progress",
      error: { code: ErrorCodes.GENERATION_IN_PROGRESS, message: "Generation is already in progress." },
    };
  }

  glog.info("playlist.generation_started", { attempt: row.attempts, existing_playlist_id: row.spotify_playlist_id });

  try {
    const ranked = await rpc<TopTrackRow[]>(db, "get_monthly_top_tracks", {
      p_user_id: user.id,
      p_year: ym.year,
      p_month: ym.month,
      p_limit: TOP_TRACK_LIMIT,
    });
    const uris = selectPlaylistUris(ranked);
    glog.info("ranking.calculated", {
      ranked_tracks: ranked.length,
      playlist_tracks: uris.length,
      top_play_count: ranked[0]?.play_count ?? 0,
    });

    if (uris.length === 0) {
      await updateRow(db, row.id, {
        status: "completed",
        total_tracks: 0,
        track_uris: [],
        skip_reason: "NO_LISTENING_DATA",
        generated_at: new Date().toISOString(),
        lease_expires_at: null,
        error_message: null,
      });
      glog.info("playlist.skipped_empty_month");
      return { ...result, status: "skipped_empty", total_tracks: 0 };
    }

    let playlistId = row.spotify_playlist_id;
    let playlistUrl: string | null = result.spotify_playlist_url;
    let mode: "append" | "replace" = "replace";

    if (!playlistId) {
      const existing = await api.findOwnPlaylist((p) => isGeneratedPlaylist(p, ym, user.spotify_user_id));
      if (existing) {
        playlistId = existing.id;
        playlistUrl = existing.external_urls?.spotify ?? null;
        result.recovered_existing_playlist = true;
        glog.warn("playlist.recovered_orphan", { playlist_id: playlistId });
      } else {
        const created = await api.createPlaylist(name, description, false);
        playlistId = created.id;
        playlistUrl = created.external_urls?.spotify ?? null;
        mode = "append";
        glog.info("playlist.created", { playlist_id: playlistId });
      }
      // Persist immediately so a later failure never leads to a duplicate playlist.
      await updateRow(db, row.id, { spotify_playlist_id: playlistId, spotify_playlist_url: playlistUrl });
    }

    let written;
    try {
      written = await writeItems(api, playlistId, uris, mode, glog);
    } catch (err) {
      // Stored playlist deleted by the user in Spotify → create a fresh one.
      if (err instanceof SpotifyApiError && err.httpStatus === 404 && mode === "replace") {
        glog.warn("playlist.stored_playlist_missing", { playlist_id: playlistId });
        const created = await api.createPlaylist(name, description, false);
        playlistId = created.id;
        playlistUrl = created.external_urls?.spotify ?? null;
        await updateRow(db, row.id, { spotify_playlist_id: playlistId, spotify_playlist_url: playlistUrl });
        written = await writeItems(api, playlistId, uris, "append", glog);
      } else {
        throw err;
      }
    }

    await updateRow(db, row.id, {
      status: "completed",
      snapshot_id: written.snapshot,
      total_tracks: written.added.length,
      track_uris: written.added,
      generated_at: new Date().toISOString(),
      lease_expires_at: null,
      error_message: null,
      skip_reason: written.skipped.length ? `SKIPPED_${written.skipped.length}_UNAVAILABLE_TRACKS` : null,
    });
    glog.info("playlist.completed", {
      playlist_id: playlistId,
      tracks_added: written.added.length,
      tracks_skipped: written.skipped.length,
    });
    return {
      ...result,
      status: "completed",
      spotify_playlist_id: playlistId,
      spotify_playlist_url: playlistUrl,
      snapshot_id: written.snapshot,
      total_tracks: written.added.length,
      skipped_uris: written.skipped,
    };
  } catch (err) {
    const code = err instanceof AppError ? err.code : ErrorCodes.INTERNAL_ERROR;
    const message = safeErrorMessage(err);
    glog.error("playlist.failed", { code, error: message, details: err instanceof AppError ? err.details : undefined });
    try {
      await updateRow(db, row.id, {
        status: "failed",
        error_message: `${code}: ${message}`.slice(0, 1000),
        lease_expires_at: null,
      });
    } catch (recordErr) {
      glog.error("playlist.failure_record_failed", { error: recordErr });
    }
    return {
      ...result,
      status: "failed",
      error: { code, message: err instanceof AppError ? err.message : "Playlist generation failed." },
    };
  }
}
