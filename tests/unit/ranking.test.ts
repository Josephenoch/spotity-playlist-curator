import { assert, assertEquals } from "jsr:@std/assert@1";
import { isGeneratedPlaylist, selectPlaylistUris, TopTrackRow } from "../../supabase/functions/_shared/playlist.ts";
import { SpotifyPlaylist } from "../../supabase/functions/_shared/spotify-client.ts";
import { spotifyId } from "../fixtures/spotify.ts";

function row(rank: number, overrides: Partial<TopTrackRow> = {}): TopTrackRow {
  const id = spotifyId(`r${rank}`);
  return {
    rank,
    spotify_track_id: id,
    spotify_uri: `spotify:track:${id}`,
    name: `T${rank}`,
    artists: ["A"],
    album_name: null,
    album_image_url: null,
    duration_ms: 1,
    play_count: 100 - rank,
    last_played_at: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

Deno.test("top 30 selection: keeps rank order and caps at 30", () => {
  const rows = Array.from({ length: 45 }, (_, i) => row(i + 1)).reverse(); // unsorted input
  const uris = selectPlaylistUris(rows);
  assertEquals(uris.length, 30);
  assertEquals(uris[0], rows.find((r) => r.rank === 1)!.spotify_uri);
  assertEquals(uris[29], rows.find((r) => r.rank === 30)!.spotify_uri);
});

Deno.test("top 30 selection: fewer than 30 tracks → all of them", () => {
  assertEquals(selectPlaylistUris([row(1), row(2), row(3)]).length, 3);
  assertEquals(selectPlaylistUris([]), []);
});

Deno.test("top 30 selection: drops invalid/local URIs and duplicates, backfills from lower ranks", () => {
  const rows = [
    row(1),
    row(2, { spotify_uri: "spotify:local:a:b:c:1" }),
    row(3, { spotify_uri: row(1).spotify_uri }),
    ...Array.from({ length: 30 }, (_, i) => row(i + 4)),
  ];
  const uris = selectPlaylistUris(rows);
  assertEquals(uris.length, 30);
  assertEquals(new Set(uris).size, 30);
  assert(!uris.some((u) => u.startsWith("spotify:local")));
  assertEquals(uris[1], row(4).spotify_uri);
});

Deno.test("orphan playlist recognition requires exact name, description and owner", () => {
  const ym = { year: 2027, month: 1 };
  const p: SpotifyPlaylist = {
    id: "pl1",
    name: "January 2027 | Top 30",
    description:
      "My 30 most played songs in January 2027, generated automatically from my Spotify listening history.",
    snapshot_id: "s",
    public: false,
    owner: { id: "me" },
  };
  assert(isGeneratedPlaylist(p, ym, "me"));
  assert(!isGeneratedPlaylist(p, ym, "someone-else"));
  assert(!isGeneratedPlaylist({ ...p, name: "January 2027 | Top 30 (copy)" }, ym, "me"));
  assert(!isGeneratedPlaylist({ ...p, description: "my own notes" }, ym, "me"));
  assert(!isGeneratedPlaylist(p, { year: 2027, month: 2 }, "me"));
});
