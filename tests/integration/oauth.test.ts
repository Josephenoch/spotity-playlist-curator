import { assert, assertEquals } from "jsr:@std/assert@1";
import { sha256Hex } from "../../supabase/functions/_shared/encryption.ts";
import { handler as callback } from "../../supabase/functions/spotify-callback/handler.ts";
import { handler as disconnect } from "../../supabase/functions/spotify-disconnect/handler.ts";
import { handler as sync } from "../../supabase/functions/spotify-sync/handler.ts";
import { handler as status } from "../../supabase/functions/sync-status/handler.ts";
import { generateState } from "../../supabase/functions/_shared/spotify-oauth.ts";
import { connectUser, itest, playsFrom } from "./flows.ts";
import { call, json } from "./setup.ts";

itest("OAuth: connect + callback stores user, encrypted credentials and runs initial sync", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T10:00:00Z", [1, 2, 3]);
  const { res, body } = await connectUser(spotify);
  assertEquals(res.status, 200, JSON.stringify(body));
  assertEquals(body.data.spotify_user_id, "mock-user-1");
  assertEquals(body.data.timezone, "Africa/Lagos");
  assertEquals(body.data.initial_sync.status, "succeeded");
  assertEquals(body.data.initial_sync.events_inserted, 3);
  assert(!JSON.stringify(body).includes("mock-access"), "token leaked in response");
  assert(!JSON.stringify(body).includes("mock-refresh"), "token leaked in response");

  // token exchange request carried the configured redirect_uri
  const tokenReq = spotify.find("POST", /^\/api\/token$/)[0];
  assertEquals(tokenReq.body.grant_type, "authorization_code");
  assert(tokenReq.body.redirect_uri.endsWith("/functions/v1/spotify-callback"));

  const { data: cred } = await db.from("spotify_credentials").select("*").single();
  assert(cred.access_token_encrypted.startsWith("v1."));
  assert(cred.refresh_token_encrypted.startsWith("v1."));
  assert(!cred.access_token_encrypted.includes("mock-access"));
  assertEquals(cred.status, "active");
  assertEquals([...cred.scopes].sort(), ["playlist-modify-private", "user-read-private", "user-read-recently-played"]);

  const { data: run } = await db.from("sync_runs").select("trigger,status").single();
  assertEquals(run, { trigger: "oauth_callback", status: "succeeded" });
  const { count } = await db.from("oauth_states").select("*", { count: "exact", head: true });
  assertEquals(count, 0, "state must be consumed");
});

itest("OAuth: unknown state is rejected before any token exchange", async ({ spotify }) => {
  const res = await call(callback, { query: { code: "valid-code", state: generateState() } });
  assertEquals(res.status, 400);
  assertEquals((await json(res)).error.code, "OAUTH_STATE_INVALID");
  assertEquals(spotify.find("POST", /^\/api\/token$/).length, 0);
});

itest("OAuth: a consumed state cannot be replayed", async ({ db, spotify }) => {
  const state = generateState();
  await db.from("oauth_states").insert({ state_hash: await sha256Hex(state), expires_at: new Date(Date.now() + 60_000).toISOString() });
  const first = await call(callback, { query: { code: "valid-code", state } });
  assertEquals(first.status, 200);
  spotify.validCodes.add("another");
  const replay = await call(callback, { query: { code: "another", state } });
  assertEquals(replay.status, 400);
  assertEquals((await json(replay)).error.code, "OAUTH_STATE_INVALID");
});

itest("OAuth: expired state is rejected", async ({ db, spotify }) => {
  const state = generateState();
  await db.from("oauth_states").insert({ state_hash: await sha256Hex(state), expires_at: new Date(Date.now() - 1000).toISOString() });
  const res = await call(callback, { query: { code: "valid-code", state } });
  assertEquals((await json(res)).error.code, "OAUTH_STATE_INVALID");
  assertEquals(spotify.find("POST", /^\/api\/token$/).length, 0);
});

itest("OAuth: user denial and missing scopes", async ({ db, spotify }) => {
  const denied = await call(callback, { query: { error: "access_denied", state: generateState() } });
  assertEquals(denied.status, 400);
  assertEquals((await json(denied)).error.code, "SPOTIFY_AUTH_DENIED");

  spotify.grantedScope = "user-read-private";
  const { res, body } = await connectUser(spotify);
  assertEquals(res.status, 403);
  assertEquals(body.error.code, "SPOTIFY_SCOPES_MISSING");
  const { count } = await db.from("spotify_credentials").select("*", { count: "exact", head: true });
  assertEquals(count, 0);
});

itest("OAuth: invalid authorization code → SPOTIFY_AUTH_FAILED", async ({ db }) => {
  const state = generateState();
  await db.from("oauth_states").insert({ state_hash: await sha256Hex(state), expires_at: new Date(Date.now() + 60_000).toISOString() });
  const res = await call(callback, { query: { code: "bogus", state } });
  assertEquals(res.status, 502);
  assertEquals((await json(res)).error.code, "SPOTIFY_AUTH_FAILED");
});

itest("OAuth: reconnecting the same Spotify account reuses the user row", async ({ db, spotify }) => {
  const a = await connectUser(spotify);
  const b = await connectUser(spotify, "second-code");
  assertEquals(a.body.data.user_id, b.body.data.user_id);
  const { count } = await db.from("app_users").select("*", { count: "exact", head: true });
  assertEquals(count, 1);
});

itest("disconnect removes credentials; later syncs report not connected", async ({ db, spotify }) => {
  await connectUser(spotify);
  const res = await call(disconnect, { admin: true, body: {} });
  assertEquals(res.status, 200);
  assertEquals((await json(res)).data.credentials_deleted, true);
  const { count } = await db.from("spotify_credentials").select("*", { count: "exact", head: true });
  assertEquals(count, 0);

  const st = await json(await call(status, { admin: true }));
  assertEquals(st.data.collection_health, "disconnected");
  assertEquals(st.data.spotify_connection, { connected: false });

  const s = await call(sync, { admin: true, body: {} });
  assertEquals(s.status, 409);
  assertEquals((await json(s)).error.code, "SPOTIFY_NOT_CONNECTED");

  // cron skips disconnected users entirely
  const cron = await json(await call(sync, { cron: true, body: {} }));
  assertEquals(cron.data.users, 0);
});

itest("disconnect with delete_history removes all user data", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T10:00:00Z", [1, 2]);
  await connectUser(spotify);
  const res = await call(disconnect, { admin: true, body: { delete_history: true } });
  assertEquals((await json(res)).data.history_deleted, true);
  for (const t of ["app_users", "listening_events", "sync_runs", "sync_state"]) {
    const { count } = await db.from(t).select("*", { count: "exact", head: true });
    assertEquals(count, 0, t);
  }
});
