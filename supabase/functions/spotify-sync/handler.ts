/**
 * POST /functions/v1/spotify-sync
 *   cron  (x-cron-secret): syncs every user with active credentials.
 *   admin (x-api-key):     manual sync. Body: { "user_id"?: uuid }
 */
import { listActiveUsers, resolveUser } from "../_shared/database.ts";
import { AppError, ErrorCodes } from "../_shared/errors.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { spotifyForUser } from "../_shared/spotify-token.ts";
import { runSync, SyncResult } from "../_shared/sync.ts";
import { assertOnlyKeys, parseOptionalUuid, readJsonBody } from "../_shared/validation.ts";

export const handler = createHandler(
  { name: "spotify-sync", methods: ["POST"], auth: "admin_or_cron" },
  async ({ req, db, log, caller }) => {
    const body = await readJsonBody(req);
    const client = db();

    if (caller === "cron") {
      const users = await listActiveUsers(client);
      log.info("cron.sync_started", { users: users.length });
      const results: SyncResult[] = [];
      for (const user of users) {
        results.push(await runSync(client, user, "cron", spotifyForUser(client, user.id, log), log));
      }
      const summary = {
        users: users.length,
        succeeded: results.filter((r) => r.status === "succeeded").length,
        skipped: results.filter((r) => r.status === "skipped").length,
        failed: results.filter((r) => r.status === "failed").length,
        events_inserted: results.reduce((n, r) => n + r.events_inserted, 0),
      };
      log.info("cron.sync_finished", summary);
      return ok({ ...summary, results });
    }

    assertOnlyKeys(body, ["user_id"]);
    const user = await resolveUser(client, parseOptionalUuid(body.user_id, "user_id"));
    const result = await runSync(client, user, "manual", spotifyForUser(client, user.id, log), log);
    if (result.status === "skipped") {
      throw new AppError(ErrorCodes.SYNC_IN_PROGRESS, "Another synchronization is already running.", 409);
    }
    if (result.status === "failed") {
      const code = result.error?.code ?? ErrorCodes.INTERNAL_ERROR;
      const status = code === ErrorCodes.SPOTIFY_REAUTH_REQUIRED || code === ErrorCodes.SPOTIFY_NOT_CONNECTED
        ? 409
        : code === ErrorCodes.SPOTIFY_RATE_LIMITED
        ? 503
        : 502;
      throw new AppError(code, result.error?.message ?? "Synchronization failed.", status);
    }
    return ok(result);
  },
);
