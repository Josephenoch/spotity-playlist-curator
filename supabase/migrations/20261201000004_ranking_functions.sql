-- =============================================================================
-- 004: Database functions — locks, OAuth state, rate limiting, atomic sync
-- ingestion, monthly ranking/statistics, and playlist generation claims.
--
-- All functions are SECURITY DEFINER with an empty search_path and are
-- executable only by service_role (never anon/authenticated).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Lease locks
-- -----------------------------------------------------------------------------
create or replace function public.try_acquire_lock(p_lock_key text, p_owner_id text, p_ttl_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_acquired boolean;
begin
  insert into public.job_locks as l (lock_key, owner_id, acquired_at, expires_at)
  values (p_lock_key, p_owner_id, now(), now() + make_interval(secs => p_ttl_seconds))
  on conflict (lock_key) do update
    set owner_id = excluded.owner_id,
        acquired_at = excluded.acquired_at,
        expires_at = excluded.expires_at
    where l.expires_at < now() or l.owner_id = excluded.owner_id
  returning true into v_acquired;
  return coalesce(v_acquired, false);
end;
$$;

create or replace function public.release_lock(p_lock_key text, p_owner_id text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with d as (
    delete from public.job_locks where lock_key = p_lock_key and owner_id = p_owner_id returning 1
  )
  select exists (select 1 from d);
$$;

-- -----------------------------------------------------------------------------
-- OAuth state: atomic single-use consumption of an unexpired state hash.
-- -----------------------------------------------------------------------------
create or replace function public.consume_oauth_state(p_state_hash text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_found boolean;
begin
  delete from public.oauth_states where expires_at < now() - interval '1 day';
  delete from public.oauth_states
   where state_hash = p_state_hash and expires_at > now()
  returning true into v_found;
  return coalesce(v_found, false);
end;
$$;

-- -----------------------------------------------------------------------------
-- Fixed-window rate limiter. Returns true when the call is within the limit.
-- -----------------------------------------------------------------------------
create or replace function public.check_rate_limit(p_bucket text, p_max integer, p_window_seconds integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_window timestamptz;
  v_hits integer;
begin
  v_window := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  insert into public.rate_limits as r (bucket, window_start, hits)
  values (p_bucket, v_window, 1)
  on conflict (bucket, window_start) do update set hits = r.hits + 1
  returning hits into v_hits;

  if random() < 0.02 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;
  return v_hits <= p_max;
end;
$$;

-- -----------------------------------------------------------------------------
-- Sync lifecycle
-- -----------------------------------------------------------------------------

-- Acquire the per-user sync lock and open a sync_runs row.
-- Returns acquired=false (and no run) if another sync holds the lock.
create or replace function public.start_sync_run(p_user_id uuid, p_trigger text, p_lock_ttl_seconds integer default 300)
returns table (run_id uuid, acquired boolean, checkpoint timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_run uuid := gen_random_uuid();
  v_cp timestamptz;
begin
  if not public.try_acquire_lock('sync:' || p_user_id::text, v_run::text, p_lock_ttl_seconds) then
    return query select null::uuid, false, null::timestamptz;
    return;
  end if;

  insert into public.sync_state (user_id) values (p_user_id) on conflict (user_id) do nothing;
  update public.sync_state s
     set last_attempted_sync_at = now()
   where s.user_id = p_user_id
  returning s.last_synced_at into v_cp;

  insert into public.sync_runs (id, user_id, trigger, checkpoint_before, status)
  values (v_run, p_user_id, p_trigger, v_cp, 'running');

  return query select v_run, true, v_cp;
end;
$$;

-- Atomically: upsert tracks, insert events (duplicates ignored by the unique
-- constraint), advance the checkpoint, mark the run succeeded, release lock.
-- Either all of it commits or none of it does.
create or replace function public.complete_sync_run(
  p_run_id uuid,
  p_tracks jsonb,
  p_events jsonb,
  p_pages_fetched integer,
  p_gap_suspected boolean
)
returns table (events_found integer, events_inserted integer, checkpoint_after timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user uuid;
  v_cp timestamptz;
  v_max timestamptz;
  v_new_cp timestamptz;
  v_found integer;
  v_inserted integer;
begin
  select r.user_id, r.checkpoint_before into v_user, v_cp
    from public.sync_runs r
   where r.id = p_run_id and r.status = 'running'
   for update;
  if not found then
    raise exception 'sync run % is not running', p_run_id using errcode = 'P0002';
  end if;

  -- Refuse to commit if our lease expired and someone else took over.
  if not exists (
    select 1 from public.job_locks
     where lock_key = 'sync:' || v_user::text and owner_id = p_run_id::text
  ) then
    raise exception 'sync lock for run % was lost', p_run_id using errcode = '55P03';
  end if;

  insert into public.tracks as t (
    spotify_track_id, spotify_uri, name, artists, artist_ids, album_name, album_image_url, duration_ms
  )
  select x.spotify_track_id, x.spotify_uri, x.name, coalesce(x.artists, '{}'), coalesce(x.artist_ids, '{}'),
         x.album_name, x.album_image_url, x.duration_ms
    from jsonb_to_recordset(coalesce(p_tracks, '[]'::jsonb)) as x(
      spotify_track_id text, spotify_uri text, name text, artists text[], artist_ids text[],
      album_name text, album_image_url text, duration_ms integer
    )
  on conflict (spotify_track_id) do update
    set spotify_uri = excluded.spotify_uri,
        name = excluded.name,
        artists = excluded.artists,
        artist_ids = excluded.artist_ids,
        album_name = excluded.album_name,
        album_image_url = excluded.album_image_url,
        duration_ms = excluded.duration_ms
    where (t.spotify_uri, t.name, t.artists, t.artist_ids, t.album_name, t.album_image_url, t.duration_ms)
          is distinct from
          (excluded.spotify_uri, excluded.name, excluded.artists, excluded.artist_ids,
           excluded.album_name, excluded.album_image_url, excluded.duration_ms);

  with ev as (
    select distinct on (e.spotify_track_id, e.played_at) e.spotify_track_id, e.played_at, e.context_uri
      from jsonb_to_recordset(coalesce(p_events, '[]'::jsonb))
           as e(spotify_track_id text, played_at timestamptz, context_uri text)
     order by e.spotify_track_id, e.played_at
  ),
  ins as (
    insert into public.listening_events (user_id, spotify_track_id, played_at, context_uri)
    select v_user, ev.spotify_track_id, ev.played_at, ev.context_uri from ev
    on conflict on constraint listening_events_user_track_played_at_key do nothing
    returning 1
  )
  select (select count(*) from ev)::int, (select count(*) from ins)::int, (select max(ev.played_at) from ev)
    into v_found, v_inserted, v_max;

  v_new_cp := greatest(v_cp, v_max);  -- greatest() ignores NULLs

  update public.sync_state s
     set last_synced_at = v_new_cp,
         last_successful_sync_at = now(),
         last_error = null,
         consecutive_failures = 0
   where s.user_id = v_user;

  update public.sync_runs r
     set status = 'succeeded',
         completed_at = now(),
         events_found = v_found,
         events_inserted = v_inserted,
         pages_fetched = coalesce(p_pages_fetched, 0),
         gap_suspected = coalesce(p_gap_suspected, false),
         checkpoint_after = v_new_cp
   where r.id = p_run_id;

  delete from public.job_locks where lock_key = 'sync:' || v_user::text and owner_id = p_run_id::text;

  return query select v_found, v_inserted, v_new_cp;
end;
$$;

-- Record a failed run; the checkpoint is NOT advanced.
create or replace function public.fail_sync_run(p_run_id uuid, p_error_code text, p_error_message text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  update public.sync_runs r
     set status = 'failed', completed_at = now(),
         error_code = left(p_error_code, 100), error_message = left(p_error_message, 1000)
   where r.id = p_run_id and r.status = 'running'
  returning r.user_id into v_user;

  if v_user is null then
    return;
  end if;

  update public.sync_state s
     set consecutive_failures = s.consecutive_failures + 1,
         last_error = left(coalesce(p_error_code, 'ERROR') || ': ' || coalesce(p_error_message, ''), 1000),
         last_error_at = now()
   where s.user_id = v_user;

  delete from public.job_locks where lock_key = 'sync:' || v_user::text and owner_id = p_run_id::text;
end;
$$;

-- -----------------------------------------------------------------------------
-- Ranking engine
-- -----------------------------------------------------------------------------

-- Half-open UTC interval [start_utc, end_utc) for a calendar month in a timezone.
create or replace function public.month_bounds(p_year integer, p_month integer, p_timezone text)
returns table (start_utc timestamptz, end_utc timestamptz)
language sql
stable
set search_path = ''
as $$
  select
    pg_catalog.make_timestamptz(p_year, p_month, 1, 0, 0, 0, p_timezone),
    pg_catalog.make_timestamptz(
      case when p_month = 12 then p_year + 1 else p_year end,
      case when p_month = 12 then 1 else p_month + 1 end,
      1, 0, 0, 0, p_timezone
    );
$$;

-- Top N tracks for a user's calendar month (in the user's timezone).
-- Ordering: play count desc, most recent play desc, track id (deterministic).
create or replace function public.get_monthly_top_tracks(
  p_user_id uuid, p_year integer, p_month integer, p_limit integer default 30
)
returns table (
  rank integer,
  spotify_track_id text,
  spotify_uri text,
  name text,
  artists text[],
  album_name text,
  album_image_url text,
  duration_ms integer,
  play_count integer,
  last_played_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with bounds as (
    select b.start_utc, b.end_utc
      from public.app_users u
     cross join lateral public.month_bounds(p_year, p_month, u.timezone) b
     where u.id = p_user_id
  ),
  agg as (
    select e.spotify_track_id as track_id, count(*)::int as plays, max(e.played_at) as last_play
      from public.listening_events e, bounds
     where e.user_id = p_user_id
       and e.played_at >= bounds.start_utc
       and e.played_at < bounds.end_utc
     group by e.spotify_track_id
  )
  select
    (row_number() over (order by a.plays desc, a.last_play desc, a.track_id))::int,
    t.spotify_track_id, t.spotify_uri, t.name, t.artists, t.album_name, t.album_image_url,
    t.duration_ms, a.plays, a.last_play
  from agg a
  join public.tracks t on t.spotify_track_id = a.track_id
  order by a.plays desc, a.last_play desc, a.track_id
  limit greatest(1, least(coalesce(p_limit, 30), 100));
$$;

-- Total plays / unique tracks per month for the N months ending at (year, month).
create or replace function public.get_monthly_play_counts(
  p_user_id uuid, p_year integer, p_month integer, p_months integer default 6
)
returns table (year integer, month integer, total_plays integer, unique_tracks integer)
language sql
stable
security definer
set search_path = ''
as $$
  with u as (select timezone from public.app_users where id = p_user_id),
  months as (
    select extract(year from d)::int as y, extract(month from d)::int as m
      from generate_series(
        pg_catalog.make_date(p_year, p_month, 1)
          - pg_catalog.make_interval(months => greatest(1, least(coalesce(p_months, 6), 36)) - 1),
        pg_catalog.make_date(p_year, p_month, 1),
        interval '1 month'
      ) as d
  )
  select months.y, months.m, count(e.id)::int, count(distinct e.spotify_track_id)::int
    from months
   cross join u
   cross join lateral public.month_bounds(months.y, months.m, u.timezone) b
    left join public.listening_events e
      on e.user_id = p_user_id and e.played_at >= b.start_utc and e.played_at < b.end_utc
   group by months.y, months.m
   order by months.y, months.m;
$$;

-- Full monthly statistics as JSON.
create or replace function public.get_monthly_stats(p_user_id uuid, p_year integer, p_month integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text;
  v_start timestamptz;
  v_end timestamptz;
  v_totals jsonb;
  v_artists jsonb;
  v_unique_artists integer;
  v_top jsonb;
  v_history jsonb;
begin
  select timezone into v_tz from public.app_users where id = p_user_id;
  if v_tz is null then
    raise exception 'user % not found', p_user_id using errcode = 'P0002';
  end if;
  select b.start_utc, b.end_utc into v_start, v_end from public.month_bounds(p_year, p_month, v_tz) b;

  select jsonb_build_object(
           'total_plays', count(*)::int,
           'unique_tracks', count(distinct e.spotify_track_id)::int,
           'first_play_at', min(e.played_at),
           'last_play_at', max(e.played_at),
           'total_listening_ms_estimate', coalesce(sum(t.duration_ms), 0)::bigint
         )
    into v_totals
    from public.listening_events e
    join public.tracks t on t.spotify_track_id = e.spotify_track_id
   where e.user_id = p_user_id and e.played_at >= v_start and e.played_at < v_end;

  with artist_plays as (
    select coalesce(a.artist_id, 'name:' || a.artist_name) as artist_key,
           min(a.artist_id) as artist_id,
           min(a.artist_name) as artist_name,
           count(*)::int as plays,
           count(distinct e.spotify_track_id)::int as unique_tracks
      from public.listening_events e
      join public.tracks t on t.spotify_track_id = e.spotify_track_id
     cross join lateral unnest(t.artist_ids, t.artists) as a(artist_id, artist_name)
     where e.user_id = p_user_id and e.played_at >= v_start and e.played_at < v_end
       and a.artist_name is not null
     group by 1
  )
  select count(*)::int,
         coalesce(
           (select jsonb_agg(jsonb_build_object(
                     'artist_id', x.artist_id, 'name', x.artist_name,
                     'play_count', x.plays, 'unique_tracks', x.unique_tracks)
                   order by x.plays desc, x.artist_name)
              from (select * from artist_plays order by plays desc, artist_name limit 10) x),
           '[]'::jsonb)
    into v_unique_artists, v_artists
    from artist_plays;

  select to_jsonb(tt) into v_top
    from public.get_monthly_top_tracks(p_user_id, p_year, p_month, 1) tt;

  select coalesce(jsonb_agg(to_jsonb(h) order by h.year, h.month), '[]'::jsonb)
    into v_history
    from public.get_monthly_play_counts(p_user_id, p_year, p_month, 6) h;

  return jsonb_build_object(
    'year', p_year,
    'month', p_month,
    'timezone', v_tz,
    'period_start_utc', v_start,
    'period_end_utc', v_end,
    'total_plays', (v_totals ->> 'total_plays')::int,
    'unique_tracks', (v_totals ->> 'unique_tracks')::int,
    'unique_artists', v_unique_artists,
    'first_play_at', v_totals -> 'first_play_at',
    'last_play_at', v_totals -> 'last_play_at',
    'total_listening_ms_estimate', (v_totals ->> 'total_listening_ms_estimate')::bigint,
    'most_played_track', v_top,
    'top_artists', v_artists,
    'history', v_history
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- Monthly playlist generation claim (idempotency + concurrency guard).
--   already_completed : nothing to do (unless p_force)
--   in_progress       : another worker holds an unexpired lease
--   claimed           : caller owns the lease; row is now 'processing'
-- A row left in 'processing' with an expired lease (crashed worker) or in
-- 'failed' is re-claimable; its spotify_playlist_id is preserved so the
-- worker resumes instead of creating a second playlist.
-- -----------------------------------------------------------------------------
create or replace function public.claim_monthly_playlist(
  p_user_id uuid,
  p_year integer,
  p_month integer,
  p_playlist_name text,
  p_lease_seconds integer default 300,
  p_force boolean default false
)
returns table (claim_result text, row_data jsonb)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  r public.monthly_playlists;
begin
  insert into public.monthly_playlists (user_id, year, month, status, playlist_name)
  values (p_user_id, p_year, p_month, 'pending', p_playlist_name)
  on conflict (user_id, year, month) do nothing;

  select * into r from public.monthly_playlists m
   where m.user_id = p_user_id and m.year = p_year and m.month = p_month
   for update;

  if r.status = 'completed' and not p_force then
    return query select 'already_completed'::text, to_jsonb(r);
    return;
  end if;

  if r.status = 'processing' and r.lease_expires_at is not null and r.lease_expires_at > now() then
    return query select 'in_progress'::text, to_jsonb(r);
    return;
  end if;

  update public.monthly_playlists m
     set status = 'processing',
         attempts = m.attempts + 1,
         started_at = now(),
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         error_message = null,
         playlist_name = coalesce(m.playlist_name, p_playlist_name)
   where m.id = r.id
  returning * into r;

  return query select 'claimed'::text, to_jsonb(r);
end;
$$;

-- -----------------------------------------------------------------------------
-- Privileges: service_role only.
-- -----------------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.set_updated_at()',
    'public.validate_timezone()',
    'public.try_acquire_lock(text, text, integer)',
    'public.release_lock(text, text)',
    'public.consume_oauth_state(text)',
    'public.check_rate_limit(text, integer, integer)',
    'public.start_sync_run(uuid, text, integer)',
    'public.complete_sync_run(uuid, jsonb, jsonb, integer, boolean)',
    'public.fail_sync_run(uuid, text, text)',
    'public.month_bounds(integer, integer, text)',
    'public.get_monthly_top_tracks(uuid, integer, integer, integer)',
    'public.get_monthly_play_counts(uuid, integer, integer, integer)',
    'public.get_monthly_stats(uuid, integer, integer)',
    'public.claim_monthly_playlist(uuid, integer, integer, text, integer, boolean)'
  ]
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
