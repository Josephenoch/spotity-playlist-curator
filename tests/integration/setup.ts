/**
 * Integration test harness: local Supabase (via `supabase status`) + mock
 * Spotify server. Refuses to run against anything other than localhost so
 * it can never touch a remote/production database.
 */
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import { resetDbForTests } from "../../supabase/functions/_shared/database.ts";
import { generateKey } from "../../supabase/functions/_shared/encryption.ts";
import { MockSpotify } from "./mock-spotify.ts";

export const API_KEY = "test-admin-api-key-" + "a".repeat(32);
export const CRON_SECRET = "test-cron-secret-" + "b".repeat(32);

async function localSupabaseEnv(): Promise<Record<string, string>> {
  const out = await new Deno.Command("supabase", { args: ["status", "-o", "env"], stdout: "piped", stderr: "piped" })
    .output();
  if (!out.success) {
    throw new Error("Local Supabase is not running. Start it with `supabase start`.\n" + new TextDecoder().decode(out.stderr));
  }
  const env: Record<string, string> = {};
  for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
    const m = line.match(/^([A-Z_]+)="?(.*?)"?$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

let ctx: { db: SupabaseClient; spotify: MockSpotify } | null = null;

export async function setup(): Promise<{ db: SupabaseClient; spotify: MockSpotify }> {
  if (ctx) return ctx;
  const local = await localSupabaseEnv();
  const apiUrl = local.API_URL;
  const serviceKey = local.SECRET_KEY ?? local.SERVICE_ROLE_KEY;
  if (!apiUrl || !serviceKey) throw new Error("Could not read API_URL / service key from `supabase status`.");
  const host = new URL(apiUrl).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`Refusing to run integration tests against non-local Supabase (${host}).`);
  }

  const spotify = new MockSpotify();
  spotify.start();

  const vars: Record<string, string> = {
    SUPABASE_URL: apiUrl,
    SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    SPOTIFY_CLIENT_ID: "test-client-id",
    SPOTIFY_CLIENT_SECRET: "test-client-secret",
    SPOTIFY_REDIRECT_URI: `${apiUrl}/functions/v1/spotify-callback`,
    SPOTIFY_API_BASE: `${spotify.baseUrl}/v1`,
    SPOTIFY_ACCOUNTS_BASE: spotify.baseUrl,
    TOKEN_ENCRYPTION_KEY: generateKey(),
    APP_API_KEY: API_KEY,
    CRON_SECRET: CRON_SECRET,
    LOG_SILENT: Deno.env.get("TEST_LOGS") === "true" ? "false" : "true",
  };
  Deno.env.delete("SUPABASE_SECRET_KEYS");
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v);
  resetDbForTests();

  const db = createClient(apiUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  ctx = { db, spotify };
  return ctx;
}

export async function teardown(): Promise<void> {
  if (ctx) await ctx.spotify.stop();
  ctx = null;
}

/** Delete all application rows (local DB only — guarded in setup()). */
export async function resetData(db: SupabaseClient): Promise<void> {
  const steps: [string, string][] = [
    ["listening_events", "id"],
    ["monthly_playlists", "id"],
    ["sync_runs", "id"],
    ["sync_state", "user_id"],
    ["spotify_credentials", "user_id"],
    ["app_users", "id"],
    ["tracks", "spotify_track_id"],
    ["oauth_states", "state_hash"],
    ["job_locks", "lock_key"],
    ["rate_limits", "bucket"],
  ];
  for (const [table, col] of steps) {
    const { error } = await db.from(table).delete().not(col, "is", null);
    if (error) throw new Error(`reset ${table}: ${error.message}`);
  }
}

export function call(
  handler: (req: Request) => Promise<Response>,
  opts: {
    method?: string;
    path?: string;
    query?: Record<string, string | number>;
    body?: unknown;
    admin?: boolean;
    cron?: boolean;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const url = new URL(`http://localhost/functions/v1/${opts.path ?? "fn"}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.admin) headers["x-api-key"] = API_KEY;
  if (opts.cron) headers["x-cron-secret"] = CRON_SECRET;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return handler(
    new Request(url, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

export async function json(res: Response): Promise<any> {
  return await res.json();
}
