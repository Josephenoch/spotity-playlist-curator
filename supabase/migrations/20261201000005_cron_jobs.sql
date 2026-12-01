-- =============================================================================
-- 005: Scheduled jobs (pg_cron → pg_net → Edge Functions).
--
-- No secrets live in this migration. The job commands read two Vault secrets
-- at run time:
--   project_url  e.g. https://<project-ref>.supabase.co
--   cron_secret  must equal the CRON_SECRET Edge Function secret
-- Create them with scripts/setup-cron.sql. Until they exist, jobs log a
-- warning and do nothing.
-- =============================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Invoke an allow-listed Edge Function with the cron secret header.
create or replace function private.invoke_edge_function(p_function text, p_body jsonb default '{}'::jsonb)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_request_id bigint;
begin
  if p_function not in ('spotify-sync', 'generate-monthly-playlist') then
    raise exception 'function % is not allowed to be invoked by cron', p_function using errcode = '42501';
  end if;

  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'project_url' limit 1;
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'cron_secret' limit 1;

  if v_url is null or v_secret is null then
    raise warning 'invoke_edge_function(%): Vault secrets project_url/cron_secret are not configured; skipping', p_function;
    return null;
  end if;

  select net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/' || p_function,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
    body := coalesce(p_body, '{}'::jsonb),
    timeout_milliseconds := 150000
  ) into v_request_id;

  return v_request_id;
end;
$$;

revoke all on function private.invoke_edge_function(text, jsonb) from public, anon, authenticated;

-- Every 30 minutes: collect recently played tracks for all connected users.
select cron.schedule(
  'spotify-sync-every-30-min',
  '*/30 * * * *',
  $$ select private.invoke_edge_function('spotify-sync'); $$
);

-- 2nd of each month, 01:00 UTC (= 02:00 Africa/Lagos, UTC+1, no DST):
-- generate the previous month's playlist. The function itself resolves the
-- previous month in each user's configured timezone and is idempotent.
select cron.schedule(
  'monthly-playlist-generation',
  '0 1 2 * *',
  $$ select private.invoke_edge_function('generate-monthly-playlist'); $$
);

-- Read-only view of job configuration and latest run, for status endpoints.
create or replace function public.get_cron_jobs()
returns table (
  jobname text,
  schedule text,
  active boolean,
  last_run_status text,
  last_run_started_at timestamptz,
  last_run_finished_at timestamptz,
  last_run_message text
)
language sql
stable
security definer
set search_path = ''
as $$
  select j.jobname::text, j.schedule::text, j.active,
         d.status::text, d.start_time, d.end_time, left(d.return_message, 300)
    from cron.job j
    left join lateral (
      select r.status, r.start_time, r.end_time, r.return_message
        from cron.job_run_details r
       where r.jobid = j.jobid
       order by r.start_time desc
       limit 1
    ) d on true
   where j.jobname in ('spotify-sync-every-30-min', 'monthly-playlist-generation')
   order by j.jobname;
$$;

revoke all on function public.get_cron_jobs() from public, anon, authenticated;
grant execute on function public.get_cron_jobs() to service_role;
