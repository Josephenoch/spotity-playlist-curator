import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { AppError, SpotifyApiError } from "../../supabase/functions/_shared/errors.ts";
import { PlayHistoryItem, RecentlyPlayedPage, SpotifyApi } from "../../supabase/functions/_shared/spotify-client.ts";
import {
  collectRecentlyPlayed,
  detectGap,
  normalizeRecentlyPlayed,
} from "../../supabase/functions/_shared/sync.ts";
import { play, recentlyPlayedFixture, track } from "../fixtures/spotify.ts";
import "./helpers.ts";

Deno.test("normalize: maps fixture to tracks + events, skips local/null, collapses duplicates", () => {
  const r = normalizeRecentlyPlayed(recentlyPlayedFixture.items);
  assertEquals(r.events.length, 3);
  assertEquals(r.tracks.length, 2);
  assertEquals(r.skipped, 2); // local file + null track
  assertEquals(r.duplicates, 1); // same play, different timestamp formatting
  const t1 = track(1);
  assertEquals(r.tracks.find((t) => t.spotify_track_id === t1.id), {
    spotify_track_id: t1.id!,
    spotify_uri: t1.uri,
    name: "Song 1",
    artists: ["Artist 1"],
    artist_ids: [t1.artists[0].id],
    album_name: "Album 1",
    album_image_url: t1.album!.images![0].url,
    duration_ms: t1.duration_ms,
  });
  assertEquals(r.events[0], {
    spotify_track_id: t1.id!,
    played_at: "2027-01-01T00:40:00.000Z",
    context_uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
  });
  // timestamps normalized to millisecond ISO UTC
  assert(r.events.every((e) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.played_at)));
});

Deno.test("normalize: same track at different times = distinct plays", () => {
  const t = track(9);
  const r = normalizeRecentlyPlayed([play(t, "2027-01-01T10:00:00Z"), play(t, "2027-01-01T10:04:00Z")]);
  assertEquals(r.events.length, 2);
  assertEquals(r.tracks.length, 1);
});

Deno.test("normalize: rejects invalid timestamps, episodes and malformed ids", () => {
  const r = normalizeRecentlyPlayed([
    play(track(1), "not-a-date"),
    play(track(2, { type: "episode" }), "2027-01-01T00:00:00Z"),
    play(track(3, { id: "bad id!" }), "2027-01-01T00:00:00Z"),
  ]);
  assertEquals(r.events.length, 0);
  assertEquals(r.skipped, 3);
});

/** Fake SpotifyApi that serves scripted recently-played pages. */
function fakeApi(pages: Record<string, RecentlyPlayedPage | Error>): SpotifyApi & { requested: string[] } {
  const api = new SpotifyApi(() => Promise.resolve("t"), undefined, {}, "https://api.spotify.com/v1");
  const requested: string[] = [];
  api.getRecentlyPlayedPage = (url: string) => {
    requested.push(url);
    const key = Object.keys(pages).find((k) => url.includes(k));
    const p = key ? pages[key] : { items: [], next: null };
    return p instanceof Error ? Promise.reject(p) : Promise.resolve(p);
  };
  return Object.assign(api, { requested });
}

Deno.test("collect: uses after = checkpoint − 2 minutes and limit=50", async () => {
  const api = fakeApi({});
  await collectRecentlyPlayed(api, new Date("2027-01-01T12:00:00.000Z"));
  const expectedAfter = Date.parse("2027-01-01T12:00:00.000Z") - 120_000;
  assertEquals(api.requested[0], `/me/player/recently-played?limit=50&after=${expectedAfter}`);
});

Deno.test("collect: first sync has no cursor", async () => {
  const api = fakeApi({});
  await collectRecentlyPlayed(api, null);
  assertEquals(api.requested[0], "/me/player/recently-played?limit=50");
});

Deno.test("collect: follows next links across pages", async () => {
  const p1Items = Array.from({ length: 50 }, (_, i) => play(track(i), new Date(Date.UTC(2027, 0, 1, 0, i)).toISOString()));
  const api = fakeApi({
    "limit=50&after": {
      items: p1Items,
      next: "https://api.spotify.com/v1/me/player/recently-played?after=999&limit=50",
    },
    "after=999": { items: [play(track(99), "2027-01-01T02:00:00Z")], next: null },
  });
  const r = await collectRecentlyPlayed(api, new Date("2026-12-31T00:00:00Z"));
  assertEquals(r.pages, 2);
  assertEquals(r.items.length, 51);
  assertEquals(r.truncated, false);
});

Deno.test("collect: a failing page aborts the whole collection", async () => {
  const api = fakeApi({
    "limit=50&after": {
      items: [play(track(1), "2027-01-01T00:00:00Z")],
      next: "https://api.spotify.com/v1/me/player/recently-played?after=5&limit=50",
    },
    "after=5": new SpotifyApiError(502, "bad gateway"),
  });
  await assertRejects(() => collectRecentlyPlayed(api, new Date("2026-12-31T00:00:00Z")), SpotifyApiError);
});

Deno.test("collect: stops at max pages and flags truncation", async () => {
  let n = 0;
  const api = new SpotifyApi(() => Promise.resolve("t"), undefined, {}, "https://api.spotify.com/v1");
  api.getRecentlyPlayedPage = () =>
    Promise.resolve({
      items: [play(track(n), new Date(Date.UTC(2027, 0, 1, 0, n)).toISOString())],
      next: `https://api.spotify.com/v1/me/player/recently-played?after=${++n}&limit=50`,
    });
  const r = await collectRecentlyPlayed(api, new Date("2026-12-31T00:00:00Z"), { maxPages: 3 });
  assertEquals(r.pages, 3);
  assert(r.truncated);
  assert(r.gapSuspected);
});

Deno.test("SpotifyApi refuses to follow pagination links to other hosts (token leak guard)", () => {
  const api = new SpotifyApi(() => Promise.resolve("t"), undefined, {}, "https://api.spotify.com/v1");
  assertEquals(api.resolveUrl("/me"), "https://api.spotify.com/v1/me");
  assertEquals(
    api.resolveUrl("https://api.spotify.com/v1/me/player/recently-played?before=1"),
    "https://api.spotify.com/v1/me/player/recently-played?before=1",
  );
  for (const bad of ["https://evil.example/v1/me", "https://api.spotify.com.evil.example/v1/me", "http://api.spotify.com/v1/me"]) {
    try {
      api.resolveUrl(bad);
      throw new Error("should have thrown for " + bad);
    } catch (e) {
      assert(e instanceof AppError);
    }
  }
});

Deno.test("gap detection", () => {
  const cp = new Date("2027-01-01T12:00:00Z");
  const items = (startIso: string, n: number): PlayHistoryItem[] =>
    Array.from({ length: n }, (_, i) => play(track(i), new Date(Date.parse(startIso) + i * 180_000).toISOString()));
  assertEquals(detectGap(items("2027-01-01T13:00:00Z", 50), null, false), false, "first sync");
  assertEquals(detectGap(items("2027-01-01T13:00:00Z", 10), cp, false), false, "fewer than max → complete");
  assertEquals(detectGap(items("2027-01-01T11:59:00Z", 50), cp, false), false, "overlaps checkpoint");
  assertEquals(detectGap(items("2027-01-01T13:00:00Z", 50), cp, false), true, "full window, no overlap");
  assertEquals(detectGap([], cp, true), true, "truncated");
});
