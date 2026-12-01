/**
 * RLS / privilege checks and cron configuration, using the public
 * (anon/publishable) key exactly as an attacker who found it would.
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { createClient } from "npm:@supabase/supabase-js@2";
import { connectedUserId, itest, playsFrom } from "./flows.ts";

async function anonClient() {
  const out = await new Deno.Command("supabase", { args: ["status", "-o", "env"], stdout: "piped" }).output();
  const env: Record<string, string> = {};
  for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
    const m = line.match(/^([A-Z_]+)="?(.*?)"?$/);
    if (m) env[m[1]] = m[2];
  }
  return createClient(env.API_URL, env.PUBLISHABLE_KEY ?? env.ANON_KEY, { auth: { persistSession: false } });
}

const TABLES = [
  "app_users",
  "spotify_credentials",
  "tracks",
  "listening_events",
  "monthly_playlists",
  "sync_runs",
  "sync_state",
  "oauth_states",
  "job_locks",
  "rate_limits",
];

itest("RLS: anonymous clients can neither read nor write any table", async ({ spotify }) => {
  spotify.history = playsFrom("2026-11-30T10:00:00Z", [1, 2]);
  await connectedUserId(spotify);
  const anon = await anonClient();
  for (const t of TABLES) {
    const { data, error } = await anon.from(t).select("*").limit(5);
    assert(error || (data ?? []).length === 0, `${t} readable by anon`);
    const ins = await anon.from(t).insert({});
    assert(ins.error, `${t} writable by anon`);
  }
});

itest("RLS: anonymous clients cannot execute privileged functions", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  const anon = await anonClient();
  const calls: [string, Record<string, unknown>][] = [
    ["get_monthly_top_tracks", { p_user_id: userId, p_year: 2026, p_month: 11 }],
    ["get_monthly_stats", { p_user_id: userId, p_year: 2026, p_month: 11 }],
    ["consume_oauth_state", { p_state_hash: "x" }],
    ["try_acquire_lock", { p_lock_key: "x", p_owner_id: "y", p_ttl_seconds: 1 }],
    ["check_rate_limit", { p_bucket: "x", p_max: 1, p_window_seconds: 1 }],
    ["get_cron_jobs", {}],
    ["start_sync_run", { p_user_id: userId, p_trigger: "manual" }],
  ];
  for (const [fn, args] of calls) {
    const { error } = await anon.rpc(fn, args);
    assert(error, `${fn} executable by anon`);
  }
  // sanity: the service role can
  const { error } = await db.rpc("get_monthly_top_tracks", { p_user_id: userId, p_year: 2026, p_month: 11 });
  assertEquals(error, null);
});

itest("cron: both jobs are scheduled with the expected expressions", async ({ db }) => {
  const { data, error } = await db.rpc("get_cron_jobs");
  assertEquals(error, null);
  const jobs = Object.fromEntries((data as any[]).map((j) => [j.jobname, j]));
  assertEquals(jobs["spotify-sync-every-30-min"].schedule, "*/30 * * * *");
  assertEquals(jobs["spotify-sync-every-30-min"].active, true);
  assertEquals(jobs["monthly-playlist-generation"].schedule, "0 1 2 * *");
  assertEquals(jobs["monthly-playlist-generation"].active, true);
});
