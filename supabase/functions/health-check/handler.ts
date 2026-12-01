/**
 * GET /functions/v1/health-check   (public, rate limited)
 * Liveness + database reachability + whether required secrets are present.
 * Returns no data, counts, identifiers, or secret values.
 */
import { getDb } from "../_shared/database.ts";
import { createHandler } from "../_shared/handler.ts";
import { fail, ok } from "../_shared/responses.ts";

const REQUIRED_SECRETS = [
  "SPOTIFY_CLIENT_ID",
  "SPOTIFY_CLIENT_SECRET",
  "SPOTIFY_REDIRECT_URI",
  "TOKEN_ENCRYPTION_KEY",
  "APP_API_KEY",
  "CRON_SECRET",
];

export const handler = createHandler(
  { name: "health-check", methods: ["GET"], auth: "public", rateLimit: { max: 60, windowSeconds: 60 } },
  async ({ log, requestId }) => {
    const started = performance.now();
    let database: "ok" | "error" = "ok";
    try {
      const { error } = await getDb().from("app_users").select("id", { head: true }).limit(1);
      if (error) throw error;
    } catch (err) {
      database = "error";
      log.error("health.database_error", { error: err });
    }
    const configured = REQUIRED_SECRETS.every((n) => !!Deno.env.get(n));
    const body = {
      status: database === "ok" && configured ? "ok" : "degraded",
      database,
      configuration: configured ? "complete" : "incomplete",
      latency_ms: Math.round(performance.now() - started),
      time: new Date().toISOString(),
    };
    if (database !== "ok") return fail("SERVICE_UNAVAILABLE", "Database is unreachable.", 503, requestId);
    return ok(body);
  },
);
