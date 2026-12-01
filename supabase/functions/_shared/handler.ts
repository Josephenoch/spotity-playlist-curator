/**
 * Common request pipeline for every Edge Function:
 * request id → method check → rate limit → auth → handler → error mapping
 * → structured access log.
 *
 * `auth` is mandatory, so every function must explicitly declare whether it
 * is public, admin-only, cron-only or admin-or-cron.
 */
import { authenticate, AuthMode, Caller, checkRateLimit, clientIp } from "./auth.ts";
import { Db, getDb } from "./database.ts";
import { AppError, ErrorCodes } from "./errors.ts";
import { createLogger, Logger } from "./logger.ts";
import { errorResponse, fail } from "./responses.ts";

export interface HandlerContext {
  req: Request;
  url: URL;
  requestId: string;
  caller: Caller;
  log: Logger;
  db: () => Db;
}

export interface HandlerOptions {
  name: string;
  methods: string[];
  auth: AuthMode;
  /** Per-IP fixed-window limit applied before auth (public endpoints). */
  rateLimit?: { max: number; windowSeconds: number };
}

export function createHandler(
  opts: HandlerOptions,
  fn: (ctx: HandlerContext) => Promise<Response>,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const started = performance.now();
    const requestId = crypto.randomUUID();
    const url = new URL(req.url);
    const log = createLogger({ fn: opts.name, request_id: requestId });
    let status = 500;
    let caller: Caller | "unauthenticated" = "unauthenticated";
    try {
      if (!opts.methods.includes(req.method)) {
        status = 405;
        return fail(ErrorCodes.METHOD_NOT_ALLOWED, `Method ${req.method} not allowed.`, 405, requestId, {
          Allow: opts.methods.join(", "),
        });
      }
      if (opts.rateLimit) {
        // Fail open if the limiter itself is unavailable (e.g. DB outage) so
        // the health check can still report the outage.
        let allowed = true;
        try {
          allowed = await checkRateLimit(
            getDb(),
            `ip:${opts.name}:${clientIp(req)}`,
            opts.rateLimit.max,
            opts.rateLimit.windowSeconds,
          );
        } catch (err) {
          log.warn("rate_limit.unavailable", { error: err });
        }
        if (!allowed) {
          throw new AppError(ErrorCodes.RATE_LIMITED, "Too many requests.", 429, {
            retry_after: opts.rateLimit.windowSeconds,
          });
        }
      }
      caller = await authenticate(req, opts.auth, getDb, opts.name);
      const res = await fn({ req, url, requestId, caller, log: log.child({ caller }), db: getDb });
      status = res.status;
      return res;
    } catch (err) {
      const res = errorResponse(err, requestId);
      status = res.status;
      if (err instanceof AppError && err.status < 500) {
        log.warn("request.rejected", { code: err.code, status: err.status });
      } else {
        log.error("request.failed", {
          code: err instanceof AppError ? err.code : ErrorCodes.INTERNAL_ERROR,
          error: err,
          details: err instanceof AppError ? err.details : undefined,
        });
      }
      return res;
    } finally {
      log.info("request.completed", {
        method: req.method,
        status,
        caller,
        duration_ms: Math.round(performance.now() - started),
      });
    }
  };
}
