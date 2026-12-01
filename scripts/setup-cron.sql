-- =============================================================================
-- Configure the Vault secrets used by the scheduled jobs.
--
-- The cron jobs themselves are created by migration 20261201000005_cron_jobs.sql.
-- They read these Vault secrets at run time, so no secret is stored in the
-- migration, in cron.job, or in Git.
--
-- Run with psql (values passed as variables, never written to a file):
--
--   psql "$SUPABASE_DB_URL" \
--     -v project_url="https://<project-ref>.supabase.co" \
--     -v cron_secret="$CRON_SECRET" \
--     -f scripts/setup-cron.sql
--
-- Or paste into the Dashboard SQL editor after replacing :'project_url' and
-- :'cron_secret' with quoted literals (don't save the snippet).
-- Re-running is safe: existing secrets are updated in place.
-- =============================================================================

\set ON_ERROR_STOP on

begin;
-- psql variables are not interpolated inside DO blocks, so pass them via a temp table.
create temporary table _cron_cfg (name text primary key, value text not null) on commit drop;
insert into _cron_cfg values ('project_url', :'project_url'), ('cron_secret', :'cron_secret');

do $$
declare
  r record;
  v_id uuid;
begin
  for r in select * from _cron_cfg loop
    if r.name = 'project_url' and r.value !~ '^https?://[^/]+$' then
      raise exception 'project_url must look like https://<ref>.supabase.co (no trailing path)';
    end if;
    if r.name = 'cron_secret' and length(r.value) < 32 then
      raise exception 'cron_secret must be at least 32 characters';
    end if;
    select id into v_id from vault.secrets where name = r.name;
    if v_id is null then
      perform vault.create_secret(r.value, r.name, 'Used by pg_cron to invoke Edge Functions');
    else
      perform vault.update_secret(v_id, r.value, r.name);
    end if;
  end loop;
end;
$$;
commit;

-- Show configuration (no secret values).
select name, created_at, updated_at from vault.secrets where name in ('project_url', 'cron_secret');
select jobid, jobname, schedule, active from cron.job order by jobname;

-- -----------------------------------------------------------------------------
-- Useful commands
-- -----------------------------------------------------------------------------
-- Trigger a job immediately:
--   select private.invoke_edge_function('spotify-sync');
--   select private.invoke_edge_function('generate-monthly-playlist');
-- Inspect the HTTP result (a few seconds later):
--   select id, status_code, left(content::text, 300), created from net._http_response order by created desc limit 5;
-- Recent job runs:
--   select jobid, status, start_time, return_message from cron.job_run_details order by start_time desc limit 10;
-- Pause / resume:
--   select cron.alter_job(jobid, active := false) from cron.job where jobname = 'spotify-sync-every-30-min';
