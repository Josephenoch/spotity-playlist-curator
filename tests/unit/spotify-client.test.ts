import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { AppError, SpotifyApiError } from "../../supabase/functions/_shared/errors.ts";
import {
  backoffDelay,
  fetchWithRetry,
  parseRetryAfter,
  SpotifyApi,
} from "../../supabase/functions/_shared/spotify-client.ts";
import { stubFetch } from "./helpers.ts";

function opts(sleeps: number[]) {
  return { sleep: (ms: number) => (sleeps.push(ms), Promise.resolve()), maxRetries: 3, baseDelayMs: 100 };
}

Deno.test("429 honours Retry-After then succeeds", async () => {
  const sleeps: number[] = [];
  const calls = stubFetch((_c, i) =>
    i === 0 ? new Response("", { status: 429, headers: { "Retry-After": "2" } }) : Response.json({ ok: 1 })
  );
  try {
    const res = await fetchWithRetry("https://api.spotify.com/v1/me", {}, opts(sleeps));
    assertEquals(await res.json(), { ok: 1 });
    assertEquals(calls.length, 2);
    assertEquals(sleeps, [2250]);
  } finally {
    calls.restore();
  }
});

Deno.test("429 with a very long Retry-After fails fast with SPOTIFY_RATE_LIMITED", async () => {
  const calls = stubFetch(() => new Response("", { status: 429, headers: { "Retry-After": "3600" } }));
  try {
    const err = await assertRejects(() => fetchWithRetry("https://x/v1/me", {}, opts([])), SpotifyApiError);
    assertEquals(err.code, "SPOTIFY_RATE_LIMITED");
    assertEquals(calls.length, 1);
  } finally {
    calls.restore();
  }
});

Deno.test("5xx retried with exponential backoff, then gives up", async () => {
  const sleeps: number[] = [];
  const calls = stubFetch(() => new Response("oops", { status: 503 }));
  try {
    const err = await assertRejects(() => fetchWithRetry("https://x/v1/me", {}, opts(sleeps)), SpotifyApiError);
    assertEquals(err.httpStatus, 503);
    assertEquals(calls.length, 4); // 1 + 3 retries
    assertEquals(sleeps.length, 3);
    assert(sleeps[0] >= 50 && sleeps[0] <= 100);
    assert(sleeps[2] >= 200 && sleeps[2] <= 400);
  } finally {
    calls.restore();
  }
});

Deno.test("network errors are retried", async () => {
  const calls = stubFetch((_c, i) => {
    if (i < 2) throw new TypeError("connection reset");
    return Response.json({ ok: true });
  });
  try {
    const res = await fetchWithRetry("https://x/v1/me", {}, opts([]));
    assertEquals(res.status, 200);
    assertEquals(calls.length, 3);
  } finally {
    calls.restore();
  }
});

Deno.test("4xx is not retried and message is surfaced without secrets", async () => {
  const calls = stubFetch(() => Response.json({ error: { status: 403, message: "Forbidden" } }, { status: 403 }));
  try {
    const err = await assertRejects(() => fetchWithRetry("https://x/v1/me", {}, opts([])), SpotifyApiError);
    assertEquals(calls.length, 1);
    assert(err.message.includes("Forbidden"));
  } finally {
    calls.restore();
  }
});

Deno.test("SpotifyApi retries once with a force-refreshed token on 401", async () => {
  const forced: boolean[] = [];
  const api = new SpotifyApi((force) => {
    forced.push(force);
    return Promise.resolve(force ? "fresh" : "stale");
  }, undefined, { sleep: () => Promise.resolve() }, "https://api.spotify.com/v1");
  const calls = stubFetch((c) =>
    c.headers.get("authorization") === "Bearer fresh"
      ? Response.json({ id: "me", display_name: "Me" })
      : Response.json({ error: { status: 401, message: "The access token expired" } }, { status: 401 })
  );
  try {
    const me = await api.getMe();
    assertEquals(me.id, "me");
    assertEquals(forced, [false, true]);
  } finally {
    calls.restore();
  }
});

Deno.test("playlist helpers use current /me/playlists and /playlists/{id}/items endpoints with uris", async () => {
  const api = new SpotifyApi(() => Promise.resolve("t"), undefined, {}, "https://api.spotify.com/v1");
  const calls = stubFetch((c) =>
    c.url.endsWith("/me/playlists")
      ? Response.json({ id: "pl", snapshot_id: "s0", name: "n", owner: { id: "me" } }, { status: 201 })
      : Response.json({ snapshot_id: "s1" }, { status: 201 })
  );
  try {
    await api.createPlaylist("January 2027 | Top 30", "desc");
    const uris = Array.from({ length: 150 }, (_, i) => `spotify:track:${String(i).padStart(22, "0")}`);
    assertEquals(await api.addPlaylistItems("pl", uris), "s1");
    await api.replacePlaylistItems("pl", uris.slice(0, 30));

    assertEquals(calls[0].url, "https://api.spotify.com/v1/me/playlists");
    assertEquals(JSON.parse(calls[0].body!), {
      name: "January 2027 | Top 30",
      description: "desc",
      public: false,
      collaborative: false,
    });
    assertEquals(calls[1].url, "https://api.spotify.com/v1/playlists/pl/items");
    assertEquals(calls[1].method, "POST");
    assertEquals(JSON.parse(calls[1].body!).uris.length, 100); // batched at 100
    assertEquals(JSON.parse(calls[2].body!).uris.length, 50);
    assertEquals(calls[3].method, "PUT");
    assertEquals(calls[3].url, "https://api.spotify.com/v1/playlists/pl/items");
    assert(!calls.some((c) => c.url.includes("/tracks")), "deprecated /tracks endpoint used");
  } finally {
    calls.restore();
  }
  await assertRejects(() => api.replacePlaylistItems("pl", new Array(101).fill("x")), AppError);
});

Deno.test("Retry-After parsing and backoff bounds", () => {
  assertEquals(parseRetryAfter("5"), 5);
  assertEquals(parseRetryAfter(null), undefined);
  assertEquals(parseRetryAfter("garbage"), undefined);
  const now = Date.parse("2027-01-01T00:00:00Z");
  assertEquals(parseRetryAfter("Fri, 01 Jan 2027 00:00:10 GMT", now), 10);
  for (let a = 0; a < 10; a++) {
    const d = backoffDelay(a, { baseDelayMs: 500, maxDelayMs: 8000 });
    assert(d <= 8000 && d >= Math.min(8000, 500 * 2 ** a) / 2);
  }
});
