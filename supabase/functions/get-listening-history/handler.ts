/**
 * GET /functions/v1/get-listening-history   (admin)
 * Query: limit (1-200, default 50), cursor (opaque, from next_cursor),
 *        from / to (ISO-8601, played_at range, to is exclusive), user_id.
 * Newest first, keyset pagination on (played_at, id).
 */
import { dbError, resolveUser } from "../_shared/database.ts";
import { base64UrlToBytes, bytesToBase64Url } from "../_shared/encryption.ts";
import { AppError, ErrorCodes } from "../_shared/errors.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import {
  assertOnlyKeys,
  isUuid,
  parseIntInRange,
  parseIsoTimestamp,
  parseOptionalUuid,
  queryParams,
} from "../_shared/validation.ts";

export function encodeCursor(playedAt: string, id: string): string {
  return bytesToBase64Url(new TextEncoder().encode(`${playedAt}|${id}`));
}

export function decodeCursor(cursor: string): { playedAt: string; id: string } {
  try {
    if (cursor.length > 200) throw new Error();
    const [playedAt, id] = new TextDecoder().decode(base64UrlToBytes(cursor)).split("|");
    if (!playedAt || Number.isNaN(Date.parse(playedAt)) || !isUuid(id)) throw new Error();
    return { playedAt: new Date(playedAt).toISOString(), id };
  } catch {
    throw new AppError(ErrorCodes.VALIDATION_FAILED, "'cursor' is invalid.", 400);
  }
}

interface EventRow {
  id: string;
  played_at: string;
  context_uri: string | null;
  tracks: { spotify_track_id: string; spotify_uri: string; name: string; artists: string[]; album_name: string | null };
}

export const handler = createHandler(
  { name: "get-listening-history", methods: ["GET"], auth: "admin" },
  async ({ url, db }) => {
    const q = queryParams(url);
    assertOnlyKeys(q, ["limit", "cursor", "from", "to", "user_id"]);
    const limit = parseIntInRange(q.limit, "limit", 1, 200) ?? 50;
    const from = parseIsoTimestamp(q.from, "from");
    const to = parseIsoTimestamp(q.to, "to");
    const cursor = q.cursor ? decodeCursor(q.cursor) : undefined;
    const client = db();
    const user = await resolveUser(client, parseOptionalUuid(q.user_id, "user_id"));

    let query = client
      .from("listening_events")
      .select("id,played_at,context_uri,tracks(spotify_track_id,spotify_uri,name,artists,album_name)")
      .eq("user_id", user.id)
      .order("played_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1);
    if (from) query = query.gte("played_at", from.toISOString());
    if (to) query = query.lt("played_at", to.toISOString());
    if (cursor) {
      query = query.or(`played_at.lt.${cursor.playedAt},and(played_at.eq.${cursor.playedAt},id.lt.${cursor.id})`);
    }
    const { data, error } = await query;
    if (error) throw dbError("listening_events.page", error);
    const rows = (data ?? []) as unknown as EventRow[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return ok({
      items: page.map((r) => ({
        id: r.id,
        played_at: r.played_at,
        context_uri: r.context_uri,
        track: r.tracks,
      })),
      next_cursor: rows.length > limit && last ? encodeCursor(new Date(last.played_at).toISOString(), last.id) : null,
    });
  },
);
