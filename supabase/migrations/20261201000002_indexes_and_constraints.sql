-- =============================================================================
-- 002: Constraints and indexes.
-- =============================================================================

-- app_users -------------------------------------------------------------------
alter table public.app_users
  add constraint app_users_spotify_user_id_not_blank check (length(btrim(spotify_user_id)) > 0);

-- spotify_credentials ---------------------------------------------------------
alter table public.spotify_credentials
  add constraint spotify_credentials_status_check check (status in ('active', 'reauth_required')),
  add constraint spotify_credentials_ciphertext_format check (
    access_token_encrypted like 'v1.%' and refresh_token_encrypted like 'v1.%'
  );

-- tracks ----------------------------------------------------------------------
alter table public.tracks
  add constraint tracks_uri_format check (spotify_uri ~ '^spotify:track:[A-Za-z0-9]+$'),
  add constraint tracks_duration_nonnegative check (duration_ms is null or duration_ms >= 0);

-- listening_events ------------------------------------------------------------
-- Database-level duplicate prevention: the same play is reported once.
alter table public.listening_events
  add constraint listening_events_user_track_played_at_key unique (user_id, spotify_track_id, played_at);

create index listening_events_user_played_at_idx
  on public.listening_events (user_id, played_at desc);

create index listening_events_user_track_idx
  on public.listening_events (user_id, spotify_track_id);

-- monthly_playlists -----------------------------------------------------------
alter table public.monthly_playlists
  add constraint monthly_playlists_user_year_month_key unique (user_id, year, month),
  add constraint monthly_playlists_status_check
    check (status in ('pending', 'processing', 'completed', 'failed')),
  add constraint monthly_playlists_month_check check (month between 1 and 12),
  add constraint monthly_playlists_year_check check (year between 2000 and 2100),
  add constraint monthly_playlists_total_tracks_check check (total_tracks between 0 and 100);

create index monthly_playlists_user_generated_idx
  on public.monthly_playlists (user_id, year desc, month desc);

-- sync_runs -------------------------------------------------------------------
alter table public.sync_runs
  add constraint sync_runs_status_check check (status in ('running', 'succeeded', 'failed')),
  add constraint sync_runs_trigger_check check (trigger in ('cron', 'manual', 'oauth_callback')),
  add constraint sync_runs_counts_check check (
    events_found >= 0 and events_inserted >= 0 and events_inserted <= events_found and pages_fetched >= 0
  );

create index sync_runs_user_started_idx on public.sync_runs (user_id, started_at desc);
create index sync_runs_failed_idx on public.sync_runs (user_id, started_at desc) where status = 'failed';

-- sync_state ------------------------------------------------------------------
alter table public.sync_state
  add constraint sync_state_failures_nonnegative check (consecutive_failures >= 0);

-- operational -----------------------------------------------------------------
create index oauth_states_expires_idx on public.oauth_states (expires_at);
create index rate_limits_window_idx on public.rate_limits (window_start);
