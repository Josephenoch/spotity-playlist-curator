-- =============================================================================
-- 003: Row Level Security.
--
-- Access model: there is no client application. All reads/writes happen in
-- Edge Functions with the privileged (service role / secret) key, which
-- bypasses RLS. RLS is enabled on every table with NO policies for `anon` or
-- `authenticated`, so the public Data API (PostgREST) exposes nothing even if
-- the publishable/anon key leaks. Table privileges are also revoked as a
-- second layer of defence.
-- =============================================================================

do $$
declare
  t text;
begin
  foreach t in array array[
    'app_users', 'spotify_credentials', 'tracks', 'listening_events',
    'monthly_playlists', 'sync_runs', 'sync_state',
    'oauth_states', 'job_locks', 'rate_limits'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
  end loop;
end;
$$;

-- service_role needs explicit table privileges (it bypasses RLS via BYPASSRLS).
grant select, insert, update, delete on all tables in schema public to service_role;

-- Future-proofing: multi-user policies can later be added like:
--   create policy "own events" on public.listening_events for select
--     to authenticated using (user_id = (select auth.uid()));
-- once app_users.id is linked to auth.users.
