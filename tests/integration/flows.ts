import { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { handler as callbackHandler } from "../../supabase/functions/spotify-callback/handler.ts";
import { handler as connectHandler } from "../../supabase/functions/spotify-connect/handler.ts";
import { play, track } from "../fixtures/spotify.ts";
import { MockSpotify } from "./mock-spotify.ts";
import { call, json, resetData, setup } from "./setup.ts";

/** Wrap Deno.test: fresh DB + mock state for every test. */
export function itest(
  name: string,
  fn: (t: { db: SupabaseClient; spotify: MockSpotify }) => Promise<void>,
): void {
  Deno.test({
    name,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const t = await setup();
      t.spotify.reset();
      await resetData(t.db);
      await fn(t);
    },
  });
}

/** Run spotify-connect → spotify-callback like a browser would. */
export async function connectUser(spotify: MockSpotify, code = "valid-code"): Promise<{ res: Response; body: any }> {
  const connect = await json(await call(connectHandler, { admin: true }));
  const state = new URL(connect.data.authorize_url).searchParams.get("state")!;
  spotify.validCodes.add(code);
  const res = await call(callbackHandler, { query: { code, state } });
  return { res, body: await json(res) };
}

export async function connectedUserId(spotify: MockSpotify): Promise<string> {
  const { res, body } = await connectUser(spotify);
  if (res.status !== 200) throw new Error("connect failed: " + JSON.stringify(body));
  return body.data.user_id;
}

/** Insert a user directly (no OAuth) for pure ranking tests. */
export async function insertUser(db: SupabaseClient, timezone = "Africa/Lagos", spotifyUserId = "rank-user"): Promise<string> {
  const { data, error } = await db.from("app_users").insert({ spotify_user_id: spotifyUserId, timezone }).select("id")
    .single();
  if (error) throw error;
  return data.id;
}

/** Insert plays: [trackNumber, isoPlayedAt][] (tracks upserted as needed). */
export async function insertPlays(db: SupabaseClient, userId: string, plays: [number | string, string][]): Promise<void> {
  const tracks = new Map<string, Record<string, unknown>>();
  for (const [n] of plays) {
    const t = track(n);
    tracks.set(t.id!, {
      spotify_track_id: t.id,
      spotify_uri: t.uri,
      name: t.name,
      artists: t.artists.map((a) => a.name),
      artist_ids: t.artists.map((a) => a.id),
      album_name: t.album?.name,
      duration_ms: t.duration_ms,
    });
  }
  const { error: tErr } = await db.from("tracks").upsert([...tracks.values()]);
  if (tErr) throw tErr;
  const rows = plays.map(([n, at]) => ({ user_id: userId, spotify_track_id: track(n).id, played_at: at }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("listening_events").insert(rows.slice(i, i + 500));
    if (error) throw error;
  }
}

/** Build N plays spaced 3 minutes apart starting at `startIso`. */
export function playsFrom(startIso: string, trackNumbers: (number | string)[]) {
  return trackNumbers.map((n, i) => play(track(n), new Date(Date.parse(startIso) + i * 180_000).toISOString()));
}
