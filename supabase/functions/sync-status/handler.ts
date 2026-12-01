/**
 * GET /functions/v1/sync-status[?user_id=]   (admin)
 * Operational status: Spotify connection, sync health, recent errors,
 * suspected collection gaps, event count, latest playlist, schedule.
 * Never returns tokens or secrets.
 */
import { SYNC_INTERVAL_MINUTES } from "../_shared/config.ts";
import { Db, resolveUser, unwrap } from "../_shared/database.ts";
import { nextMonthlyGeneration } from "../_shared/dates.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { refreshTokenExpiresAt } from "../_shared/spotify-token.ts";
import { assertOnlyKeys, parseOptionalUuid, queryParams } from "../_shared/validation.ts";

export type CollectionHealth =
  | "healthy"
  | "degraded"
  | "stale"
  | "never_synced"
  | "reauth_required"
  | "disconnected";

/**
 * - disconnected / reauth_required : credentials missing or rejected
 * - never_synced : connected but no successful sync yet
 * - stale        : no successful sync for > 2 hours, or ≥ 3 consecutive failures.
 *                  At ~3–4 min per track, Spotify's 50-item window covers
 *                  roughly 2.5–3 hours of continuous listening, so plays may be lost.
 * - degraded     : recent failure(s) or a suspected gap in the last 24h
 */
export function computeHealth(input: {
  credentialStatus: string | null;
  lastSuccessfulSyncAt: string | null;
  consecutiveFailures: number;
  gapsLast24h: number;
  now: Date;
}): CollectionHealth {
  if (!input.credentialStatus) return "disconnected";
  if (input.credentialStatus !== "active") return "reauth_required";
  if (!input.lastSuccessfulSyncAt) return "never_synced";
  const ageMs = input.now.getTime() - Date.parse(input.lastSuccessfulSyncAt);
  if (ageMs > 2 * 3600_000 || input.consecutiveFailures >= 3) return "stale";
  if (input.consecutiveFailures > 0 || input.gapsLast24h > 0) return "degraded";
  return "healthy";
}

export function nextSyncSlot(now: Date): Date {
  const ms = SYNC_INTERVAL_MINUTES * 60_000;
  return new Date(Math.floor(now.getTime() / ms) * ms + ms);
}

async function safeCronJobs(db: Db): Promise<unknown> {
  const { data, error } = await db.rpc("get_cron_jobs");
  return error ? { error: "Cron status unavailable." } : data;
}

export const handler = createHandler(
  { name: "sync-status", methods: ["GET"], auth: "admin" },
  async ({ url, db }) => {
    const q = queryParams(url);
    assertOnlyKeys(q, ["user_id"]);
    const client = db();
    const user = await resolveUser(client, parseOptionalUuid(q.user_id, "user_id"));
    const now = new Date();
    const since24h = new Date(now.getTime() - 86_400_000).toISOString();
    const since30d = new Date(now.getTime() - 30 * 86_400_000).toISOString();

    const [cred, state, lastRun, recentErrors, gaps24, gaps30, events, latestPlaylist, cronJobs] = await Promise.all([
      client.from("spotify_credentials")
        .select("status,scopes,expires_at,authorized_at,last_refreshed_at,last_refresh_error")
        .eq("user_id", user.id).maybeSingle(),
      client.from("sync_state").select("*").eq("user_id", user.id).maybeSingle(),
      client.from("sync_runs").select("id,trigger,started_at,completed_at,status,events_found,events_inserted")
        .eq("user_id", user.id).order("started_at", { ascending: false }).limit(1).maybeSingle(),
      client.from("sync_runs").select("id,trigger,started_at,completed_at,error_code,error_message")
        .eq("user_id", user.id).eq("status", "failed").order("started_at", { ascending: false }).limit(5),
      client.from("sync_runs").select("id", { count: "exact", head: true })
        .eq("user_id", user.id).eq("gap_suspected", true).gte("started_at", since24h),
      client.from("sync_runs").select("started_at", { count: "exact" })
        .eq("user_id", user.id).eq("gap_suspected", true).gte("started_at", since30d)
        .order("started_at", { ascending: false }).limit(1),
      client.from("listening_events").select("id", { count: "exact", head: true }).eq("user_id", user.id),
      client.from("monthly_playlists")
        .select("year,month,playlist_name,status,spotify_playlist_id,spotify_playlist_url,total_tracks,generated_at,error_message,skip_reason")
        .eq("user_id", user.id).order("year", { ascending: false }).order("month", { ascending: false })
        .limit(1).maybeSingle(),
      safeCronJobs(client),
    ]);

    const c = unwrap<Record<string, string | null> | null>("status.credentials", cred);
    const s = unwrap<Record<string, string | number | null> | null>("status.sync_state", state);
    const health = computeHealth({
      credentialStatus: c?.status ?? null,
      lastSuccessfulSyncAt: (s?.last_successful_sync_at as string) ?? null,
      consecutiveFailures: (s?.consecutive_failures as number) ?? 0,
      gapsLast24h: gaps24.count ?? 0,
      now,
    });

    return ok({
      user: { id: user.id, spotify_user_id: user.spotify_user_id, display_name: user.display_name, timezone: user.timezone },
      collection_health: health,
      spotify_connection: c
        ? {
          connected: true,
          status: c.status,
          scopes: c.scopes,
          access_token_expires_at: c.expires_at,
          authorized_at: c.authorized_at,
          refresh_token_expires_at_estimate: c.authorized_at
            ? refreshTokenExpiresAt(new Date(c.authorized_at)).toISOString()
            : null,
          last_token_refresh_at: c.last_refreshed_at,
          last_token_refresh_error: c.last_refresh_error,
        }
        : { connected: false },
      sync: {
        checkpoint_last_played_at: s?.last_synced_at ?? null,
        last_successful_sync_at: s?.last_successful_sync_at ?? null,
        last_attempted_sync_at: s?.last_attempted_sync_at ?? null,
        consecutive_failures: s?.consecutive_failures ?? 0,
        last_error: s?.last_error ?? null,
        last_error_at: s?.last_error_at ?? null,
        last_run: lastRun.data ?? null,
        next_expected_sync_at: nextSyncSlot(now).toISOString(),
      },
      recent_errors: recentErrors.data ?? [],
      collection_gaps: {
        suspected_last_24h: gaps24.count ?? 0,
        suspected_last_30d: gaps30.count ?? 0,
        most_recent_suspected_at: gaps30.data?.[0]?.started_at ?? null,
      },
      recorded_events: events.count ?? 0,
      latest_playlist: latestPlaylist.data ?? null,
      next_monthly_generation_at: nextMonthlyGeneration(now).toISOString(),
      cron_jobs: cronJobs,
    });
  },
);
