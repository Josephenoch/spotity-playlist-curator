import { assert, assertEquals } from "jsr:@std/assert@1";
import { handler as history } from "../../supabase/functions/get-listening-history/handler.ts";
import { handler as stats } from "../../supabase/functions/get-monthly-stats/handler.ts";
import { handler as top } from "../../supabase/functions/get-top-tracks/handler.ts";
import { track } from "../fixtures/spotify.ts";
import { insertPlays, insertUser, itest } from "./flows.ts";
import { call, json } from "./setup.ts";

const topTracks = async (db: any, userId: string, year: number, month: number, limit = 30) => {
  const { data, error } = await db.rpc("get_monthly_top_tracks", {
    p_user_id: userId,
    p_year: year,
    p_month: month,
    p_limit: limit,
  });
  if (error) throw error;
  return data as any[];
};

itest("month_bounds matches Africa/Lagos calendar month in UTC", async ({ db }) => {
  const { data } = await db.rpc("month_bounds", { p_year: 2027, p_month: 1, p_timezone: "Africa/Lagos" });
  assertEquals(new Date(data[0].start_utc).toISOString(), "2026-12-31T23:00:00.000Z");
  assertEquals(new Date(data[0].end_utc).toISOString(), "2027-01-31T23:00:00.000Z");
  const { data: dec } = await db.rpc("month_bounds", { p_year: 2026, p_month: 12, p_timezone: "Africa/Lagos" });
  assertEquals(new Date(dec[0].end_utc).toISOString(), "2026-12-31T23:00:00.000Z");
});

itest("ranking: Africa/Lagos month boundaries decide which month a play belongs to", async ({ db }) => {
  const userId = await insertUser(db);
  await insertPlays(db, userId, [
    [1, "2026-10-31T22:59:59.999Z"], // Oct 31 23:59:59 Lagos → October
    [2, "2026-10-31T23:00:00.000Z"], // Nov 1 00:00 Lagos → November
    [3, "2026-11-30T22:59:59.999Z"], // Nov 30 23:59:59 Lagos → November
    [4, "2026-11-30T23:00:00.000Z"], // Dec 1 00:00 Lagos → December
  ]);
  const nov = await topTracks(db, userId, 2026, 11);
  assertEquals(nov.map((r) => r.spotify_track_id).sort(), [track(2).id, track(3).id].sort());
  assertEquals((await topTracks(db, userId, 2026, 10)).map((r) => r.spotify_track_id), [track(1).id]);
  assertEquals((await topTracks(db, userId, 2026, 12)).map((r) => r.spotify_track_id), [track(4).id]);

  // Same data in UTC puts the 23:00Z plays in the earlier month.
  await db.from("app_users").update({ timezone: "UTC" }).eq("id", userId);
  const novUtc = await topTracks(db, userId, 2026, 11);
  assertEquals(novUtc.map((r) => r.spotify_track_id).sort(), [track(3).id, track(4).id].sort());
});

itest("ranking: play count desc, most recent play breaks ties", async ({ db }) => {
  const userId = await insertUser(db);
  await insertPlays(db, userId, [
    ...Array.from({ length: 5 }, (_, i) => [1, `2026-11-0${i + 1}T10:00:00Z`] as [number, string]),
    [2, "2026-11-10T10:00:00Z"],
    [2, "2026-11-11T10:00:00Z"],
    [2, "2026-11-12T10:00:00Z"], // B: 3 plays, last on the 12th
    [3, "2026-11-10T11:00:00Z"],
    [3, "2026-11-11T11:00:00Z"],
    [3, "2026-11-20T10:00:00Z"], // C: 3 plays, last on the 20th → ranks above B
    [4, "2026-11-25T10:00:00Z"],
  ]);
  const rows = await topTracks(db, userId, 2026, 11);
  assertEquals(rows.map((r) => [r.rank, r.name, r.play_count]), [
    [1, "Song 1", 5],
    [2, "Song 3", 3],
    [3, "Song 2", 3],
    [4, "Song 4", 1],
  ]);
  assertEquals(new Date(rows[1].last_played_at).toISOString(), "2026-11-20T10:00:00.000Z");
});

itest("ranking: returns top 30 only; limit parameter honoured", async ({ db }) => {
  const userId = await insertUser(db);
  const plays: [number, string][] = [];
  for (let t = 1; t <= 35; t++) {
    for (let p = 0; p < 36 - t; p++) plays.push([t, new Date(Date.UTC(2026, 10, 1 + (p % 28), t % 24, p % 60)).toISOString()]);
  }
  await insertPlays(db, userId, plays);
  const rows = await topTracks(db, userId, 2026, 11);
  assertEquals(rows.length, 30);
  assertEquals(rows[0].name, "Song 1");
  assertEquals(rows[29].name, "Song 30");
  assertEquals((await topTracks(db, userId, 2026, 11, 5)).length, 5);
});

itest("stats: totals, unique tracks/artists, top artists, most played, history", async ({ db }) => {
  const userId = await insertUser(db);
  await insertPlays(db, userId, [
    [1, "2026-11-02T10:00:00Z"],
    [1, "2026-11-03T10:00:00Z"],
    [1, "2026-11-04T10:00:00Z"],
    [2, "2026-11-05T10:00:00Z"],
    [3, "2026-11-06T10:00:00Z"],
    [3, "2026-10-06T10:00:00Z"], // October
  ]);
  const res = await call(stats, { admin: true, query: { year: 2026, month: 11 } });
  assertEquals(res.status, 200);
  const d = (await json(res)).data;
  assertEquals(d.total_plays, 5);
  assertEquals(d.unique_tracks, 3);
  assertEquals(d.unique_artists, 3);
  assertEquals(d.most_played_track.name, "Song 1");
  assertEquals(d.most_played_track.play_count, 3);
  assertEquals(d.top_artists[0], { artist_id: track(1).artists[0].id, name: "Artist 1", play_count: 3, unique_tracks: 1 });
  assertEquals(d.timezone, "Africa/Lagos");
  assertEquals(d.history.length, 6);
  assertEquals(d.history[5], { year: 2026, month: 11, total_plays: 5, unique_tracks: 3 });
  assertEquals(d.history[4], { year: 2026, month: 10, total_plays: 1, unique_tracks: 1 });
  assertEquals(d.comparison_to_previous_month.change, 4);
  assertEquals(d.comparison_to_previous_month.change_percent, 400);
});

itest("stats: empty month returns zeros, not errors", async ({ db }) => {
  await insertUser(db);
  const d = (await json(await call(stats, { admin: true, query: { year: 2026, month: 3 } }))).data;
  assertEquals(d.total_plays, 0);
  assertEquals(d.unique_tracks, 0);
  assertEquals(d.most_played_track, null);
  assertEquals(d.top_artists, []);
});

itest("get-top-tracks endpoint returns ranked tracks with period", async ({ db }) => {
  const userId = await insertUser(db);
  await insertPlays(db, userId, [[1, "2026-11-02T10:00:00Z"], [2, "2026-11-03T10:00:00Z"], [2, "2026-11-04T10:00:00Z"]]);
  const d = (await json(await call(top, { admin: true, query: { year: 2026, month: 11, limit: 10 } }))).data;
  assertEquals(d.count, 2);
  assertEquals(d.tracks[0].name, "Song 2");
  assertEquals(d.period_start_utc, "2026-10-31T23:00:00.000Z");
});

itest("get-listening-history: keyset pagination returns every event exactly once", async ({ db }) => {
  const userId = await insertUser(db);
  const plays: [number, string][] = Array.from({ length: 23 }, (_, i) => [i % 5, new Date(Date.UTC(2026, 10, 1, 0, i * 3)).toISOString()]);
  plays.push([7, plays[10][1]]); // same timestamp, different track → tie on played_at
  await insertPlays(db, userId, plays);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query: Record<string, string | number> = { limit: 5 };
    if (cursor) query.cursor = cursor;
    const d: any = (await json(await call(history, { admin: true, query }))).data;
    seen.push(...d.items.map((i: any) => i.id));
    cursor = d.next_cursor;
    pages++;
    if (d.items.length > 1) assert(Date.parse(d.items[0].played_at) >= Date.parse(d.items[1].played_at));
  } while (cursor && pages < 20);
  assertEquals(seen.length, 24);
  assertEquals(new Set(seen).size, 24);

  const ranged = (await json(await call(history, {
    admin: true,
    query: { from: "2026-11-01T00:00:00Z", to: "2026-11-01T00:09:00Z" },
  }))).data;
  assertEquals(ranged.items.length, 3);
  assertEquals(ranged.items[0].track.name.startsWith("Song"), true);
});

itest("timezone column rejects invalid IANA names", async ({ db }) => {
  const userId = await insertUser(db);
  const { error } = await db.from("app_users").update({ timezone: "Mars/Olympus_Mons" }).eq("id", userId);
  assert(error, "invalid timezone should be rejected");
});
