import { assert, assertEquals } from "jsr:@std/assert@1";
import { currentMonth, previousCompletedMonth } from "../../supabase/functions/_shared/dates.ts";
import { handler as generate } from "../../supabase/functions/generate-monthly-playlist/handler.ts";
import { handler as playlists } from "../../supabase/functions/get-playlists/handler.ts";
import { track } from "../fixtures/spotify.ts";
import { connectedUserId, insertPlays, itest } from "./flows.ts";
import { MockSpotify } from "./mock-spotify.ts";
import { call, json } from "./setup.ts";

const OCT = { year: 2026, month: 10 };
const NAME = "October 2026 | Top 30";
const DESCRIPTION =
  "My 30 most played songs in October 2026, generated automatically from my Spotify listening history.";

/** 35 tracks in October; track n has (36 - n) plays → rank n. */
function octoberPlays(n = 35): [number, string][] {
  const out: [number, string][] = [];
  for (let t = 1; t <= n; t++) {
    for (let p = 0; p < 36 - t; p++) {
      out.push([t, new Date(Date.UTC(2026, 9, 1 + (p % 28), 1 + (t % 20), p % 60)).toISOString()]);
    }
  }
  return out;
}

const gen = async (body: Record<string, unknown> = OCT) => {
  const res = await call(generate, { admin: true, body });
  return { status: res.status, body: await json(res) };
};

const creates = (s: MockSpotify) => s.find("POST", /^\/v1\/me\/playlists$/);

itest("generation: creates a private playlist with the top 30 in ranked order", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays());
  const { status, body } = await gen();
  assertEquals(status, 200, JSON.stringify(body));
  assertEquals(body.data.status, "completed");
  assertEquals(body.data.total_tracks, 30);

  const c = creates(spotify);
  assertEquals(c.length, 1);
  assertEquals(c[0].body, { name: NAME, description: DESCRIPTION, public: false, collaborative: false });

  const add = spotify.find("POST", /^\/v1\/playlists\/[^/]+\/items$/);
  assertEquals(add.length, 1);
  const expected = Array.from({ length: 30 }, (_, i) => track(i + 1).uri);
  assertEquals(add[0].body.uris, expected);
  assert(!spotify.requests.some((r) => r.path.endsWith("/tracks")), "deprecated /tracks endpoint used");

  const pl = [...spotify.playlists.values()][0];
  assertEquals(pl.items, expected);
  assertEquals(pl.public, false);

  const { data: row } = await db.from("monthly_playlists").select("*").single();
  assertEquals(row.status, "completed");
  assertEquals(row.spotify_playlist_id, pl.id);
  assertEquals(row.snapshot_id, pl.snapshot_id);
  assertEquals(row.total_tracks, 30);
  assertEquals(row.track_uris, expected);
  assertEquals(row.attempts, 1);
  assert(row.generated_at);
  assertEquals(row.lease_expires_at, null);
});

itest("generation: idempotent — a second run does not create another playlist", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(3));
  await gen();
  const again = await gen();
  assertEquals(again.status, 200);
  assertEquals(again.body.data.status, "already_completed");
  assertEquals(creates(spotify).length, 1);
  assertEquals(spotify.playlists.size, 1);
});

itest("generation: force regenerates by replacing items in the same playlist", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(3));
  await gen();
  await insertPlays(db, userId, Array.from({ length: 10 }, (_, i) => [3, `2026-10-29T0${i}:00:00Z`] as [number, string]));
  const { body } = await gen({ ...OCT, force: true });
  assertEquals(body.data.status, "completed");
  assertEquals(creates(spotify).length, 1);
  assertEquals(spotify.find("PUT", /\/items$/).length, 1);
  const pl = [...spotify.playlists.values()][0];
  assertEquals(pl.items[0], track(3).uri);
  assertEquals(pl.items.length, 3);
});

itest("generation: fewer than 30 tracks → playlist contains all of them", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(7));
  const { body } = await gen();
  assertEquals(body.data.total_tracks, 7);
  assertEquals([...spotify.playlists.values()][0].items.length, 7);
});

itest("generation: empty month is recorded and no playlist is created", async ({ db, spotify }) => {
  await connectedUserId(spotify);
  const { status, body } = await gen({ year: 2026, month: 9 });
  assertEquals(status, 200);
  assertEquals(body.data.status, "skipped_empty");
  assertEquals(creates(spotify).length, 0);
  const { data: row } = await db.from("monthly_playlists").select("*").single();
  assertEquals(row.status, "completed");
  assertEquals(row.skip_reason, "NO_LISTENING_DATA");
  assertEquals(row.spotify_playlist_id, null);
});

itest("generation: refuses months that have not finished in the user's timezone", async ({ spotify }) => {
  await connectedUserId(spotify);
  const cur = currentMonth(new Date(), "Africa/Lagos");
  const { status, body } = await gen({ ...cur });
  assertEquals(status, 400);
  assertEquals(body.error.code, "MONTH_NOT_COMPLETE");
});

itest("recovery: failure while adding items keeps the playlist id; retry reuses it", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(5));
  spotify.fail("POST", /^\/v1\/playlists\/[^/]+\/items$/, 500);
  const failed = await gen();
  assertEquals(failed.status, 502);
  const { data: row } = await db.from("monthly_playlists").select("*").single();
  assertEquals(row.status, "failed");
  assert(row.spotify_playlist_id, "playlist id must be persisted right after creation");
  assert(row.error_message);
  assertEquals(row.lease_expires_at, null);

  spotify.failures = [];
  const retry = await gen();
  assertEquals(retry.status, 200);
  assertEquals(retry.body.data.status, "completed");
  assertEquals(retry.body.data.spotify_playlist_id, row.spotify_playlist_id);
  assertEquals(creates(spotify).length, 1, "no second playlist");
  assertEquals(spotify.find("PUT", /\/items$/).length, 1, "retry replaces items idempotently");
  assertEquals(spotify.playlists.get(row.spotify_playlist_id)!.items.length, 5);
  const { data: done } = await db.from("monthly_playlists").select("attempts,status").single();
  assertEquals(done, { attempts: 2, status: "completed" });
});

itest("recovery: playlist created in Spotify but id never saved → adopted, not duplicated", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(4));
  // Simulate a previous attempt that crashed after POST /me/playlists, before saving the id.
  const orphan = spotify.addPlaylist({ name: NAME, description: DESCRIPTION, items: [track(1).uri] });
  spotify.addPlaylist({ name: NAME, description: "a user's own playlist with the same name" });
  await db.from("monthly_playlists").insert({
    user_id: userId,
    ...OCT,
    status: "processing",
    lease_expires_at: new Date(Date.now() - 1000).toISOString(), // crashed worker
  });

  const { body } = await gen();
  assertEquals(body.data.status, "completed");
  assertEquals(body.data.recovered_existing_playlist, true);
  assertEquals(body.data.spotify_playlist_id, orphan.id);
  assertEquals(creates(spotify).length, 0);
  assertEquals(orphan.items, [1, 2, 3, 4].map((n) => track(n).uri));
});

itest("recovery: stored playlist deleted in Spotify → a new one is created", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(2));
  const first = await gen();
  spotify.playlists.delete(first.body.data.spotify_playlist_id);
  const { body } = await gen({ ...OCT, force: true });
  assertEquals(body.data.status, "completed");
  assert(body.data.spotify_playlist_id !== first.body.data.spotify_playlist_id);
  assertEquals(creates(spotify).length, 2);
});

itest("unavailable tracks are skipped instead of failing the playlist", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(3));
  const badId = "UNAVAILABLE00000000000";
  await db.from("tracks").insert({ spotify_track_id: badId, spotify_uri: `spotify:track:${badId}`, name: "Gone" });
  await db.from("listening_events").insert(
    Array.from({ length: 50 }, (_, i) => ({ user_id: userId, spotify_track_id: badId, played_at: `2026-10-15T10:${String(i).padStart(2, "0")}:00Z` })),
  );
  const { status, body } = await gen();
  assertEquals(status, 200, JSON.stringify(body));
  assertEquals(body.data.total_tracks, 3);
  assertEquals(body.data.skipped_uris, [`spotify:track:${badId}`]);
  assertEquals([...spotify.playlists.values()][0].items, [1, 2, 3].map((n) => track(n).uri));
});

itest("concurrent generation attempts are rejected while a lease is active", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, octoberPlays(2));
  await db.from("monthly_playlists").insert({
    user_id: userId,
    ...OCT,
    status: "processing",
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const { status, body } = await gen();
  assertEquals(status, 409);
  assertEquals(body.error.code, "GENERATION_IN_PROGRESS");
  assertEquals(creates(spotify).length, 0);

  // truly parallel requests on a fresh month: exactly one playlist
  await insertPlays(db, userId, [[1, "2026-08-10T10:00:00Z"]]);
  const results = await Promise.all([1, 2, 3].map(() => gen({ year: 2026, month: 8 })));
  assertEquals(creates(spotify).length, 1);
  assert(results.some((r) => r.body.data?.status === "completed"));
});

itest("cron generation: previous completed month in the user's timezone", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  const prev = previousCompletedMonth(new Date(), "Africa/Lagos");
  const mid = new Date(Date.UTC(prev.year, prev.month - 1, 15, 12)).toISOString();
  await insertPlays(db, userId, [[1, mid], [2, mid.replace("12:", "13:")]]);
  const res = await call(generate, { cron: true, body: {} });
  assertEquals(res.status, 200);
  const body = await json(res);
  assertEquals(body.data.results[0].year, prev.year);
  assertEquals(body.data.results[0].month, prev.month);
  assertEquals(body.data.results[0].status, "completed");
  // second cron invocation is a no-op
  const again = await json(await call(generate, { cron: true, body: {} }));
  assertEquals(again.data.results[0].status, "already_completed");
  assertEquals(creates(spotify).length, 1);
});

itest("get-playlists lists generated playlists newest first", async ({ db, spotify }) => {
  const userId = await connectedUserId(spotify);
  await insertPlays(db, userId, [[1, "2026-09-10T10:00:00Z"], [2, "2026-10-10T10:00:00Z"]]);
  await gen({ year: 2026, month: 9 });
  await gen(OCT);
  const d = (await json(await call(playlists, { admin: true }))).data;
  assertEquals(d.count, 2);
  assertEquals(d.playlists.map((p: any) => p.month), [10, 9]);
  assertEquals(d.playlists[0].playlist_name, NAME);
});
