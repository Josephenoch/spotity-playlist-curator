/**
 * Application-level authentication for Edge Functions.
 *
 * Three caller classes:
 *  - public : no credentials (OAuth callback, health check). Rate limited.
 *  - admin  : `x-api-key: <APP_API_KEY>`   — manual/administrative endpoints.
 *  - cron   : `x-cron-secret: <CRON_SECRET>` — pg_cron → pg_net invocations.
 *
 * Secrets are compared in constant time. Failed attempts are rate limited per
 * client IP via a PostgreSQL counter.
 */
import { requireEnv } from "./config.ts";
import { Db, rpc } from "./database.ts";
import { timingSafeEqual } from "./encryption.ts";
import { AppError, ErrorCodes } from "./errors.ts";

export type AuthMode = "public" | "admin" | "cron" | "admin_or_cron";
export type Caller = "public" | "admin" | "cron";

export const ADMIN_HEADER = "x-api-key";
export const CRON_HEADER = "x-cron-secret";
const MIN_SECRET_LENGTH = 32;

function configuredSecret(name: "APP_API_KEY" | "CRON_SECRET"): string {
  const v = requireEnv(name);
  if (v.length < MIN_SECRET_LENGTH) {
    throw new AppError(ErrorCodes.CONFIG_ERROR, "Server is not fully configured.", 500, {
      reason: `${name} must be at least ${MIN_SECRET_LENGTH} characters`,
    });
  }
  return v;
}

/** Determine the authenticated caller class, or null if no valid credential. */
export function identifyCaller(req: Request, mode: AuthMode): Caller | null {
  if (mode === "public") return "public";
  const apiKey = req.headers.get(ADMIN_HEADER);
  const cronSecret = req.headers.get(CRON_HEADER);
  if ((mode === "admin" || mode === "admin_or_cron") && apiKey) {
    if (timingSafeEqual(apiKey, configuredSecret("APP_API_KEY"))) return "admin";
  }
  if ((mode === "cron" || mode === "admin_or_cron") && cronSecret) {
    if (timingSafeEqual(cronSecret, configuredSecret("CRON_SECRET"))) return "cron";
  }
  return null;
}

export function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim().slice(0, 64);
  return req.headers.get("x-real-ip")?.slice(0, 64) ?? "unknown";
}

/** Fixed-window counter in PostgreSQL. Returns true if the request is allowed. */
export async function checkRateLimit(db: Db, bucket: string, max: number, windowSeconds: number): Promise<boolean> {
  return await rpc<boolean>(db, "check_rate_limit", {
    p_bucket: bucket.slice(0, 200),
    p_max: max,
    p_window_seconds: windowSeconds,
  });
}

export const AUTH_FAILURE_LIMIT = { max: 10, windowSeconds: 300 };

/**
 * Enforce auth. Throws UNAUTHORIZED (401) or RATE_LIMITED (429).
 * Config errors (missing secrets) surface as 500 CONFIG_ERROR — fail closed.
 */
export async function authenticate(req: Request, mode: AuthMode, db: () => Db, fnName: string): Promise<Caller> {
  const caller = identifyCaller(req, mode);
  if (caller) return caller;
  const allowed = await checkRateLimit(
    db(),
    `authfail:${fnName}:${clientIp(req)}`,
    AUTH_FAILURE_LIMIT.max,
    AUTH_FAILURE_LIMIT.windowSeconds,
  );
  if (!allowed) {
    throw new AppError(ErrorCodes.RATE_LIMITED, "Too many failed authentication attempts.", 429, {
      retry_after: AUTH_FAILURE_LIMIT.windowSeconds,
    });
  }
  throw new AppError(ErrorCodes.UNAUTHORIZED, "Missing or invalid credentials.", 401);
}
