-- =============================================================================
-- 001: Core schema for the Spotify monthly listening tracker.
-- All tables are written only by Edge Functions using the privileged key.
-- =============================================================================

-- Shared trigger: keep updated_at current.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Validate IANA timezone names (raises on unknown zones).
create or replace function public.validate_timezone()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = new.timezone) then
    raise exception 'invalid timezone: %', new.timezone using errcode = '22023';
  end if;
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- app_users: one row per connected Spotify account (multi-user ready).
-- -----------------------------------------------------------------------------
create table public.app_users (
  id               uuid primary key default gen_random_uuid(),
  spotify_user_id  text not null unique,
  display_name     text,
  timezone         text not null default 'Africa/Lagos',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create trigger app_users_set_updated_at
  before update on public.app_users
  for each row execute function public.set_updated_at();

create trigger app_users_validate_timezone
  before insert or update of timezone on public.app_users
  for each row execute function public.validate_timezone();

-- -----------------------------------------------------------------------------
-- spotify_credentials: AES-256-GCM ciphertexts only. The key lives in Edge
-- Function secrets (TOKEN_ENCRYPTION_KEY) and never in the database.
-- -----------------------------------------------------------------------------
create table public.spotify_credentials (
  user_id                  uuid primary key references public.app_users(id) on delete cascade,
  access_token_encrypted   text not null,
  refresh_token_encrypted  text not null,
  expires_at               timestamptz not null,
  scopes                   text[] not null default '{}',
  status                   text not null default 'active',
  authorized_at            timestamptz not null default now(),
  last_refreshed_at        timestamptz,
  last_refresh_error       text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create trigger spotify_credentials_set_updated_at
  before update on public.spotify_credentials
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- tracks: Spotify track metadata cache (shared across users).
-- -----------------------------------------------------------------------------
create table public.tracks (
  spotify_track_id  text primary key,
  spotify_uri       text not null,
  name              text not null,
  artists           text[] not null default '{}',
  artist_ids        text[] not null default '{}',
  album_name        text,
  album_image_url   text,
  duration_ms       integer,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create trigger tracks_set_updated_at
  before update on public.tracks
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- listening_events: one row per play reported by Spotify.
-- -----------------------------------------------------------------------------
create table public.listening_events (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references public.app_users(id) on delete cascade,
  spotify_track_id  text not null references public.tracks(spotify_track_id),
  played_at         timestamptz not null,
  context_uri       text,
  created_at        timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- monthly_playlists: one generation record per user/month.
-- -----------------------------------------------------------------------------
create table public.monthly_playlists (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references public.app_users(id) on delete cascade,
  year                 integer not null,
  month                integer not null,
  playlist_name        text,
  spotify_playlist_id  text,
  spotify_playlist_url text,
  snapshot_id          text,
  total_tracks         integer not null default 0,
  track_uris           text[] not null default '{}',
  status               text not null default 'pending',
  attempts             integer not null default 0,
  error_message        text,
  skip_reason          text,
  started_at           timestamptz,
  lease_expires_at     timestamptz,
  generated_at         timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create trigger monthly_playlists_set_updated_at
  before update on public.monthly_playlists
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- sync_runs: audit log of every collection attempt.
-- -----------------------------------------------------------------------------
create table public.sync_runs (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references public.app_users(id) on delete cascade,
  trigger            text not null default 'cron',
  started_at         timestamptz not null default now(),
  completed_at       timestamptz,
  events_found       integer not null default 0,
  events_inserted    integer not null default 0,
  pages_fetched      integer not null default 0,
  checkpoint_before  timestamptz,
  checkpoint_after   timestamptz,
  gap_suspected      boolean not null default false,
  status             text not null default 'running',
  error_code         text,
  error_message      text
);

-- -----------------------------------------------------------------------------
-- sync_state: per-user collection cursor and health.
-- last_synced_at = newest played_at successfully stored (the cursor).
-- -----------------------------------------------------------------------------
create table public.sync_state (
  user_id                  uuid primary key references public.app_users(id) on delete cascade,
  last_synced_at           timestamptz,
  last_successful_sync_at  timestamptz,
  last_attempted_sync_at   timestamptz,
  last_error               text,
  last_error_at            timestamptz,
  consecutive_failures     integer not null default 0,
  updated_at               timestamptz not null default now()
);

create trigger sync_state_set_updated_at
  before update on public.sync_state
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- Operational tables.
-- -----------------------------------------------------------------------------

-- OAuth state: only the SHA-256 hash of the state is stored; single use.
create table public.oauth_states (
  state_hash   text primary key,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null
);

-- Lease-based locks (work across stateless HTTP/PostgREST connections).
create table public.job_locks (
  lock_key     text primary key,
  owner_id     text not null,
  acquired_at  timestamptz not null default now(),
  expires_at   timestamptz not null
);

-- Fixed-window rate limit counters.
create table public.rate_limits (
  bucket        text not null,
  window_start  timestamptz not null,
  hits          integer not null default 0,
  primary key (bucket, window_start)
);
