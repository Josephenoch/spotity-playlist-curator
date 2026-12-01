/**
 * Spotify response fixtures/builders. Shapes follow the official Web API
 * reference (play history object, track object, playlist object).
 */
import type { PlayHistoryItem, SpotifyTrack } from "../../supabase/functions/_shared/spotify-client.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Deterministic 22-char base62 Spotify-style id from a seed. */
export function spotifyId(seed: string | number): string {
  let h = 2166136261;
  const s = String(seed);
  let out = "";
  for (let i = 0; out.length < 22; i++) {
    h ^= s.charCodeAt(i % s.length) + i;
    h = Math.imul(h, 16777619) >>> 0;
    out += ALPHABET[h % 62];
  }
  return out;
}

export function track(n: number | string, overrides: Partial<SpotifyTrack> = {}): SpotifyTrack {
  const id = spotifyId(`track-${n}`);
  return {
    id,
    uri: `spotify:track:${id}`,
    name: `Song ${n}`,
    type: "track",
    is_local: false,
    duration_ms: 180_000 + Number(String(n).length) * 1000,
    artists: [{ id: spotifyId(`artist-${n}`), name: `Artist ${n}` }],
    album: {
      name: `Album ${n}`,
      images: [{ url: `https://i.scdn.co/image/${id}`, width: 640, height: 640 }],
    },
    ...overrides,
  };
}

export function play(t: SpotifyTrack, playedAt: string, contextUri: string | null = null): PlayHistoryItem {
  return {
    track: t,
    played_at: playedAt,
    context: contextUri ? { uri: contextUri, type: "playlist" } : null,
  };
}

/** A realistic single page (newest first), as returned by Spotify. */
export const recentlyPlayedFixture = {
  href: "https://api.spotify.com/v1/me/player/recently-played?limit=50",
  limit: 50,
  next: null,
  cursors: { after: "1798761600000", before: "1798758000000" },
  items: [
    play(track(1), "2027-01-01T00:40:00.000Z", "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"),
    play(track(2), "2027-01-01T00:35:12.345Z"),
    play(track(1), "2027-01-01T00:30:00.000Z"),
    {
      track: { ...track("local"), id: null, uri: "spotify:local:Artist:Album:Local+Song:200", is_local: true },
      played_at: "2027-01-01T00:20:00.000Z",
      context: null,
    },
    { track: null, played_at: "2027-01-01T00:10:00.000Z", context: null },
    play(track(1), "2027-01-01T00:30:00Z"), // same play as above with different formatting → duplicate
  ] as PlayHistoryItem[],
};

export function tokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    access_token: "BQ-test-access-token-" + crypto.randomUUID(),
    token_type: "Bearer",
    scope: "playlist-modify-private user-read-private user-read-recently-played",
    expires_in: 3600,
    refresh_token: "AQ-test-refresh-token-" + crypto.randomUUID(),
    ...overrides,
  };
}
