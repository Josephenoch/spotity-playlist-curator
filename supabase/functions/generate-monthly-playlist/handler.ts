/**
 * POST /functions/v1/generate-monthly-playlist
 *   cron  (x-cron-secret): for every active user, generate the previous
 *         completed month (in the user's timezone). Body is ignored.
 *   admin (x-api-key): Body: { "user_id"?, "year"?, "month"?, "force"? }
 *         Defaults to the previous completed month. `force` regenerates a
 *         completed month by replacing the items of the existing playlist.
 */
import { listActiveUsers, resolveUser } from "../_shared/database.ts";
import { isMonthComplete, previousCompletedMonth } from "../_shared/dates.ts";
import { AppError, ErrorCodes } from "../_shared/errors.ts";
import { createHandler } from "../_shared/handler.ts";
import { generateMonthlyPlaylist, GenerationResult } from "../_shared/playlist.ts";
import { ok } from "../_shared/responses.ts";
import { spotifyForUser } from "../_shared/spotify-token.ts";
import {
  assertOnlyKeys,
  parseBoolean,
  parseOptionalUuid,
  parseYearMonth,
  readJsonBody,
} from "../_shared/validation.ts";

export const handler = createHandler(
  { name: "generate-monthly-playlist", methods: ["POST"], auth: "admin_or_cron" },
  async ({ req, db, log, caller }) => {
    const body = await readJsonBody(req);
    const client = db();
    const now = new Date();

    if (caller === "cron") {
      const users = await listActiveUsers(client);
      log.info("cron.generation_started", { users: users.length });
      const results: GenerationResult[] = [];
      for (const user of users) {
        const ym = previousCompletedMonth(now, user.timezone);
        results.push(await generateMonthlyPlaylist(client, user, ym, spotifyForUser(client, user.id, log), log));
      }
      log.info("cron.generation_finished", {
        users: users.length,
        statuses: results.map((r) => r.status),
      });
      return ok({ users: users.length, results });
    }

    assertOnlyKeys(body, ["user_id", "year", "month", "force"]);
    const user = await resolveUser(client, parseOptionalUuid(body.user_id, "user_id"));
    const ym = parseYearMonth(body.year, body.month) ?? previousCompletedMonth(now, user.timezone);
    const force = parseBoolean(body.force, "force") ?? false;
    if (!isMonthComplete(ym, now, user.timezone)) {
      throw new AppError(
        ErrorCodes.MONTH_NOT_COMPLETE,
        `${ym.year}-${String(ym.month).padStart(2, "0")} has not finished yet in ${user.timezone}.`,
        400,
      );
    }

    const result = await generateMonthlyPlaylist(client, user, ym, spotifyForUser(client, user.id, log), log, {
      force,
    });
    if (result.status === "in_progress") {
      throw new AppError(ErrorCodes.GENERATION_IN_PROGRESS, "Generation is already in progress.", 409);
    }
    if (result.status === "failed") {
      const code = result.error?.code ?? ErrorCodes.INTERNAL_ERROR;
      const status = code === ErrorCodes.SPOTIFY_REAUTH_REQUIRED || code === ErrorCodes.SPOTIFY_NOT_CONNECTED
        ? 409
        : 502;
      throw new AppError(code, result.error?.message ?? "Playlist generation failed.", status);
    }
    return ok(result);
  },
);
