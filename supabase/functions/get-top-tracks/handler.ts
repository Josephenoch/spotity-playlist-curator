/**
 * GET /functions/v1/get-top-tracks?year=2027&month=1[&limit=30][&user_id=]   (admin)
 * Ranked by play count desc, then most recent play. Defaults to current month.
 */
import { resolveUser, rpc } from "../_shared/database.ts";
import { currentMonth, monthBoundsUtc } from "../_shared/dates.ts";
import { createHandler } from "../_shared/handler.ts";
import { TopTrackRow } from "../_shared/playlist.ts";
import { ok } from "../_shared/responses.ts";
import {
  assertOnlyKeys,
  parseIntInRange,
  parseOptionalUuid,
  parseYearMonth,
  queryParams,
} from "../_shared/validation.ts";

export const handler = createHandler(
  { name: "get-top-tracks", methods: ["GET"], auth: "admin" },
  async ({ url, db, log }) => {
    const q = queryParams(url);
    assertOnlyKeys(q, ["year", "month", "limit", "user_id"]);
    const client = db();
    const user = await resolveUser(client, parseOptionalUuid(q.user_id, "user_id"));
    const ym = parseYearMonth(q.year, q.month) ?? currentMonth(new Date(), user.timezone);
    const limit = parseIntInRange(q.limit, "limit", 1, 100) ?? 30;
    const tracks = await rpc<TopTrackRow[]>(client, "get_monthly_top_tracks", {
      p_user_id: user.id,
      p_year: ym.year,
      p_month: ym.month,
      p_limit: limit,
    });
    const bounds = monthBoundsUtc(ym.year, ym.month, user.timezone);
    log.info("ranking.calculated", { user_id: user.id, ...ym, returned: tracks.length });
    return ok({
      year: ym.year,
      month: ym.month,
      timezone: user.timezone,
      period_start_utc: bounds.start.toISOString(),
      period_end_utc: bounds.end.toISOString(),
      count: tracks.length,
      tracks,
    });
  },
);
