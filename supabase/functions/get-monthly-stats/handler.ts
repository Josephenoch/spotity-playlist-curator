/**
 * GET /functions/v1/get-monthly-stats?year=2027&month=1[&user_id=]   (admin)
 * Defaults to the current month in the user's timezone. Includes totals,
 * unique tracks/artists, most-played track, top artists, and a 6-month
 * history for comparison. One event = one play (not listening duration).
 */
import { resolveUser, rpc } from "../_shared/database.ts";
import { currentMonth } from "../_shared/dates.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { assertOnlyKeys, parseOptionalUuid, parseYearMonth, queryParams } from "../_shared/validation.ts";

export const handler = createHandler(
  { name: "get-monthly-stats", methods: ["GET"], auth: "admin" },
  async ({ url, db }) => {
    const q = queryParams(url);
    assertOnlyKeys(q, ["year", "month", "user_id"]);
    const client = db();
    const user = await resolveUser(client, parseOptionalUuid(q.user_id, "user_id"));
    const ym = parseYearMonth(q.year, q.month) ?? currentMonth(new Date(), user.timezone);
    const stats = await rpc<Record<string, unknown>>(client, "get_monthly_stats", {
      p_user_id: user.id,
      p_year: ym.year,
      p_month: ym.month,
    });
    const history = (stats.history as { year: number; month: number; total_plays: number }[]) ?? [];
    const prev = history.length >= 2 ? history[history.length - 2] : null;
    const total = stats.total_plays as number;
    return ok({
      ...stats,
      comparison_to_previous_month: prev
        ? {
          year: prev.year,
          month: prev.month,
          total_plays: prev.total_plays,
          change: total - prev.total_plays,
          change_percent: prev.total_plays > 0
            ? Math.round(((total - prev.total_plays) / prev.total_plays) * 1000) / 10
            : null,
        }
        : null,
      play_counting: "One recently-played event counts as one play; durations are estimates from track length.",
    });
  },
);
