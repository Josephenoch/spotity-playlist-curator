/**
 * POST /functions/v1/spotify-disconnect          (admin: x-api-key)
 * Body: { "user_id"?: uuid, "delete_history"?: boolean }
 *
 * Deletes the stored (encrypted) Spotify credentials so no further API calls
 * are possible. Listening history is kept unless delete_history=true, which
 * deletes the user and all their data (cascade).
 * Spotify offers no token-revocation API: also remove the app at
 * https://www.spotify.com/account/apps/ to revoke access on Spotify's side.
 */
import { dbError, resolveUser } from "../_shared/database.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { assertOnlyKeys, parseBoolean, parseOptionalUuid, readJsonBody } from "../_shared/validation.ts";

export const handler = createHandler(
  { name: "spotify-disconnect", methods: ["POST"], auth: "admin" },
  async ({ req, db, log }) => {
    const body = await readJsonBody(req);
    assertOnlyKeys(body, ["user_id", "delete_history"]);
    const userId = parseOptionalUuid(body.user_id, "user_id");
    const deleteHistory = parseBoolean(body.delete_history, "delete_history") ?? false;
    const client = db();
    const user = await resolveUser(client, userId);

    const { data: deleted, error } = await client
      .from("spotify_credentials").delete().eq("user_id", user.id).select("user_id");
    if (error) throw dbError("spotify_credentials.delete", error);

    await client.from("job_locks").delete().like("lock_key", `%${user.id}%`);

    if (deleteHistory) {
      const { error: delErr } = await client.from("app_users").delete().eq("id", user.id);
      if (delErr) throw dbError("app_users.delete", delErr);
    } else {
      await client.from("sync_state").update({
        last_error: "DISCONNECTED: Spotify account was disconnected.",
        last_error_at: new Date().toISOString(),
      }).eq("user_id", user.id);
    }

    log.info("oauth.disconnected", { user_id: user.id, had_credentials: (deleted?.length ?? 0) > 0, deleteHistory });
    return ok({
      disconnected: true,
      user_id: user.id,
      credentials_deleted: (deleted?.length ?? 0) > 0,
      history_deleted: deleteHistory,
      note: "To revoke access on Spotify's side, remove the app at https://www.spotify.com/account/apps/",
    });
  },
);
