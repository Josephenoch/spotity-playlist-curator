import { AppError, ErrorCodes } from "./errors.ts";

export interface ApiSuccess<T> {
  success: true;
  data: T;
  error: null;
}
export interface ApiFailure {
  success: false;
  data: null;
  error: { code: string; message: string; request_id?: string };
}
export type ApiBody<T> = ApiSuccess<T> | ApiFailure;

const BASE_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function successBody<T>(data: T): ApiSuccess<T> {
  return { success: true, data, error: null };
}

export function errorBody(code: string, message: string, requestId?: string): ApiFailure {
  return {
    success: false,
    data: null,
    error: requestId ? { code, message, request_id: requestId } : { code, message },
  };
}

export function ok<T>(data: T, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(successBody(data)), {
    status,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

export function fail(
  code: string,
  message: string,
  status = 400,
  requestId?: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(errorBody(code, message, requestId)), {
    status,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

/**
 * Map any thrown value to a safe error response. Unknown errors never leak
 * their message: they become a generic INTERNAL_ERROR.
 */
export function errorResponse(err: unknown, requestId?: string): Response {
  if (err instanceof AppError) {
    const headers: Record<string, string> = {};
    const retry = (err.details as { retry_after?: number } | undefined)?.retry_after;
    if (typeof retry === "number") headers["Retry-After"] = String(retry);
    return fail(err.code, err.message, err.status, requestId, headers);
  }
  return fail(ErrorCodes.INTERNAL_ERROR, "An unexpected error occurred.", 500, requestId);
}
