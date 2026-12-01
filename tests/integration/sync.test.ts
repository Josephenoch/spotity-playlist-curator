import { assert, assertEquals } from "jsr:@std/assert@1";
import { handler as sync } from "../../supabase/functions/spotify-sync/handler.ts";
import { handler as status } from "../../supabase/functions/sync-status/handler.ts";
import { play, track } from "../fixtures/spotify.ts";
import { connectedUserId, itest, playsFrom } from "./flows.ts";
import { call, json } from "./setup.ts";

const manualSync = async () => {
  const res = await call(sync, { admin: true, body: {} });
  return { status: res.status, body: await json(res) };
};

itest("sync: inserts new events and advances the checkpoint to the newest play", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T10:00:00Z", [1, 2, 3]);
  const userId = await connectedUserId(spotify);
  const { data: s1 } = await db.from("sync_state").select("*").eq("user_id", userId).single();
  assertEquals(new Date(s1.last_synced_at).toISOString(), "2026-11-30T10:06:00.000Z");

  spotify.history.push(...playsFrom("2026-11-30T11:00:00Z", [4, 1]));
  const { status: st, body } = await manualSync();
  assertEquals(st, 200, JSON.stringify(body));
  assertEquals(body.data.status, "succeeded");
  assertEquals(body.data.events_inserted, 2);

  // `after` cursor = checkpoint − 2 minutes
  const rp = spotify.find("GET", /recently-played$/);
  assertEquals(rp[rp.length - 1].search.get("after"), String(Date.parse("2026-11-30T10:06:00Z") - 120_000));
  assertEquals(rp[rp.length - 1].search.get("limit"), "50");

  const { count } = await db.from("listening_events").select("*", { count: "exact", head: true });
  assertEquals(count, 5);
  const { data: s2 } = await db.from("sync_state").select("*").eq("user_id", userId).single();
  assertEquals(new Date(s2.last_synced_at).toISOString(), "2026-11-30T11:03:00.000Z");
  assertEquals(s2.consecutive_failures, 0);
});

itest("sync: overlap window re-reads boundary events but duplicates are ignored", async ({ db, spotify }) => {
  // last play exactly at the checkpoint and one 1 minute before it → both within the 2-minute overlap
  spotify.history = [
    play(track(1), "2026-11-30T09:59:00.000Z"),
    play(track(2), "2026-11-30T10:00:00.000Z"),
  ];
  await connectedUserId(spotify);
  spotify.history.push(play(track(3), "2026-11-30T10:01:00.000Z"));
  const { body } = await manualSync();
  assertEquals(body.data.events_found, 3);
  assertEquals(body.data.events_inserted, 1);
  assertEquals(body.data.duplicates_ignored, 2);
  const { count } = await db.from("listening_events").select("*", { count: "exact", head: true });
  assertEquals(count, 3);
});

itest("database rejects duplicate events (unique user/track/played_at)", async ({ db, spotify }) => {
  spotify.history = [play(track(1), "2026-11-30T10:00:00.000Z")];
  const userId = await connectedUserId(spotify);
  const { error } = await db.from("listening_events").insert({
    user_id: userId,
    spotify_track_id: track(1).id,
    played_at: "2026-11-30T10:00:00.000Z",
  });
  assertEquals(error?.code, "23505");
});

itest("sync: paginates across multiple pages", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [0]);
  await connectedUserId(spotify);
  spotify.history.push(...playsFrom("2026-11-30T01:00:00Z", Array.from({ length: 120 }, (_, i) => i + 1)));
  const { body } = await manualSync();
  assertEquals(body.data.pages_fetched, 3);
  assertEquals(body.data.events_inserted, 120);
  assertEquals(body.data.gap_suspected, false);
  const { count } = await db.from("listening_events").select("*", { count: "exact", head: true });
  assertEquals(count, 121);
});

itest("sync: a failed page aborts the run — no events written, checkpoint unchanged", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [0]);
  const userId = await connectedUserId(spotify);
  const { data: before } = await db.from("sync_state").select("*").eq("user_id", userId).single();

  spotify.history.push(...playsFrom("2026-11-30T01:00:00Z", Array.from({ length: 80 }, (_, i) => i + 1)));
  // First page succeeds; every later page returns 500 (even after client retries).
  let firstPageServed = false;
  const original = (spotify as any).recentlyPlayed as (u: URL) => Response;
  (spotify as any).recentlyPlayed = (u: URL) => {
    if (firstPageServed) return Response.json({ error: { status: 500, message: "boom" } }, { status: 500 });
    firstPageServed = true;
    return original.call(spotify, u);
  };
  try {
    const { status: st, body } = await manualSync();
    assertEquals(st, 502);
    assertEquals(body.error.code, "SPOTIFY_UNAVAILABLE");
  } finally {
    (spotify as any).recentlyPlayed = original;
  }

  const { count } = await db.from("listening_events").select("*", { count: "exact", head: true });
  assertEquals(count, 1, "no events from the partial run may be stored");
  const { data: after } = await db.from("sync_state").select("*").eq("user_id", userId).single();
  assertEquals(after.last_synced_at, before.last_synced_at);
  assertEquals(after.consecutive_failures, 1);
  assert(after.last_error.startsWith("SPOTIFY_UNAVAILABLE"));
  const { data: runs } = await db.from("sync_runs").select("status,error_code").order("started_at");
  assertEquals(runs!.map((r) => r.status), ["succeeded", "failed"]);

  // recovery: next run picks everything up from the unchanged checkpoint
  const { body: ok } = await manualSync();
  assertEquals(ok.data.events_inserted, 80);
  const { data: healed } = await db.from("sync_state").select("*").eq("user_id", userId).single();
  assertEquals(healed.consecutive_failures, 0);
  assertEquals(healed.last_error, null);
});

itest("sync: Spotify 429 is retried using Retry-After", async ({ spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [1]);
  await connectedUserId(spotify);
  spotify.history.push(...playsFrom("2026-11-30T01:00:00Z", [2]));
  spotify.fail("GET", /recently-played$/, 429, 1, { "Retry-After": "0" });
  const { status: st, body } = await manualSync();
  assertEquals(st, 200);
  assertEquals(body.data.events_inserted, 1);
  assertEquals(spotify.find("GET", /recently-played$/).length, 3); // initial + 429 + retry
});

itest("sync: concurrent runs for the same user are prevented", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  const { data: got } = await db.rpc("try_acquire_lock", { p_lock_key: `sync:${userId}`, p_owner_id: "other-worker", p_ttl_seconds: 60 });
  assertEquals(got, true);
  const { status: st, body } = await manualSync();
  assertEquals(st, 409);
  assertEquals(body.error.code, "SYNC_IN_PROGRESS");

  // parallel attempts: exactly one wins
  await db.rpc("release_lock", { p_lock_key: `sync:${userId}`, p_owner_id: "other-worker" });
  const results = await Promise.all([manualSync(), manualSync(), manualSync()]);
  const codes = results.map((r) => r.status).sort();
  assert(codes.filter((c) => c === 200).length >= 1);
  assert(codes.every((c) => c === 200 || c === 409));
  const { count } = await db.from("sync_runs").select("*", { count: "exact", head: true }).eq("status", "running");
  assertEquals(count, 0);
});

itest("sync: expired lock (crashed worker) is taken over", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await db.from("job_locks").insert({
    lock_key: `sync:${userId}`,
    owner_id: "dead-worker",
    expires_at: new Date(Date.now() - 1000).toISOString(),
  });
  const { status: st } = await manualSync();
  assertEquals(st, 200);
});

itest("token refresh: expired access token is refreshed automatically before syncing", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  const { data: c0 } = await db.from("spotify_credentials").select("*").eq("user_id", userId).single();
  await db.from("spotify_credentials").update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq(
    "user_id",
    userId,
  );
  spotify.rotateRefreshToken = true;
  const { status: st } = await manualSync();
  assertEquals(st, 200);
  const refreshes = spotify.find("POST", /^\/api\/token$/).filter((r) => r.body.grant_type === "refresh_token");
  assertEquals(refreshes.length, 1);
  const { data: c1 } = await db.from("spotify_credentials").select("*").eq("user_id", userId).single();
  assert(Date.parse(c1.expires_at) > Date.now() + 50 * 60_000);
  assert(c1.last_refreshed_at);
  assert(c1.refresh_token_encrypted !== c0.refresh_token_encrypted, "rotated refresh token stored");
});

itest("token refresh: a 401 from Spotify triggers a forced refresh and retry", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  spotify.accessTokens.clear(); // Spotify revoked the access token early
  const { status: st } = await manualSync();
  assertEquals(st, 200);
  const { data } = await db.from("spotify_credentials").select("status").eq("user_id", userId).single();
  assertEquals(data!.status, "active");
});

itest("token refresh: invalid refresh token → reauth_required, cron stops using it", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await db.from("spotify_credentials").update({ expires_at: new Date(Date.now() - 60_000).toISOString() }).eq(
    "user_id",
    userId,
  );
  spotify.refreshTokenValid = false;
  const { status: st, body } = await manualSync();
  assertEquals(st, 409);
  assertEquals(body.error.code, "SPOTIFY_REAUTH_REQUIRED");
  const { data } = await db.from("spotify_credentials").select("status,last_refresh_error").eq("user_id", userId)
    .single();
  assertEquals(data!.status, "reauth_required");

  const cron = await json(await call(sync, { cron: true, body: {} }));
  assertEquals(cron.data.users, 0);
  const st2 = await json(await call(status, { admin: true }));
  assertEquals(st2.data.collection_health, "reauth_required");
});

itest("gap detection: full window that doesn't reach the checkpoint is flagged", async ({ db, spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [0]);
  await connectedUserId(spotify);
  spotify.retain = 50; // Spotify only exposes the most recent 50 plays
  spotify.history.push(...playsFrom("2026-11-30T02:00:00Z", Array.from({ length: 80 }, (_, i) => i + 1)));
  const { body } = await manualSync();
  assertEquals(body.data.gap_suspected, true);
  assertEquals(body.data.events_inserted, 50);
  const { data: run } = await db.from("sync_runs").select("gap_suspected").order("started_at", { ascending: false })
    .limit(1).single();
  assertEquals(run!.gap_suspected, true);
  const st = await json(await call(status, { admin: true }));
  assertEquals(st.data.collection_gaps.suspected_last_24h, 1);
  assertEquals(st.data.collection_health, "degraded");
});

itest("cron sync: syncs every active user and reports a summary", async ({ spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [1]);
  await connectedUserId(spotify);
  spotify.history.push(...playsFrom("2026-11-30T03:00:00Z", [2, 3]));
  const res = await call(sync, { cron: true, body: {} });
  assertEquals(res.status, 200);
  const body = await json(res);
  assertEquals(body.data.users, 1);
  assertEquals(body.data.succeeded, 1);
  assertEquals(body.data.events_inserted, 2);
  assertEquals(body.data.results[0].status, "succeeded");
});

itest("sync-status: reports health without exposing secrets", async ({ spotify }) => {
  spotify.history = playsFrom("2026-11-30T00:00:00Z", [1, 2]);
  await connectedUserId(spotify);
  const res = await call(status, { admin: true });
  const body = await json(res);
  assertEquals(res.status, 200);
  const d = body.data;
  assertEquals(d.collection_health, "healthy");
  assertEquals(d.spotify_connection.connected, true);
  assertEquals(d.recorded_events, 2);
  assert(d.sync.last_successful_sync_at);
  assert(d.sync.last_attempted_sync_at);
  assertEquals(d.sync.consecutive_failures, 0);
  assert(d.next_monthly_generation_at.endsWith("T01:00:00.000Z"));
  assert(Array.isArray(d.cron_jobs));
  const text = JSON.stringify(body);
  for (const forbidden of ["encrypted", "mock-access", "mock-refresh", "v1."]) {
    assert(!text.includes(forbidden), `status leaked ${forbidden}`);
  }
});
