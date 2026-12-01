/**
 * GET /functions/v1/get-playlists[?limit=24][&user_id=]   (admin)
 * Previously generated monthly playlists, newest month first.
 */
import { dbError, resolveUser } from "../_shared/database.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { assertOnlyKeys, parseIntInRange, parseOptionalUuid, queryParams } from "../_shared/validation.ts";

export const PLAYLIST_COLUMNS =
  "id,year,month,playlist_name,status,spotify_playlist_id,spotify_playlist_url,snapshot_id,total_tracks," +
  "track_uris,attempts,error_message,skip_reason,started_at,generated_at,created_at,updated_at";

export const handler = createHandler(
  { name: "get-playlists", methods: ["GET"], auth: "admin" },
  async ({ url, db }) => {
    const q = queryParams(url);
    assertOnlyKeys(q, ["limit", "user_id"]);
    const limit = parseIntInRange(q.limit, "limit", 1, 120) ?? 24;
    const client = db();
    const user = await resolveUser(client, parseOptionalUuid(q.user_id, "user_id"));
    const { data, error } = await client
      .from("monthly_playlists")
      .select(PLAYLIST_COLUMNS)
      .eq("user_id", user.id)
      .order("year", { ascending: false })
      .order("month", { ascending: false })
      .limit(limit);
    if (error) throw dbError("monthly_playlists.list", error);
    return ok({ count: data?.length ?? 0, playlists: data ?? [] });
  },
);
