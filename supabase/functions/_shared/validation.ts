import { AppError, ErrorCodes } from "./errors.ts";
import { YearMonth } from "./dates.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalid(message: string): AppError {
  return new AppError(ErrorCodes.VALIDATION_FAILED, message, 400);
}

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

export function parseOptionalUuid(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!isUuid(v)) throw invalid(`'${field}' must be a UUID.`);
  return v.toLowerCase();
}

export function parseIntInRange(
  v: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const s = typeof v === "number" ? String(v) : v;
  if (typeof s !== "string" || !/^-?\d+$/.test(s)) throw invalid(`'${field}' must be an integer.`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw invalid(`'${field}' must be between ${min} and ${max}.`);
  }
  return n;
}

export function parseBoolean(v: unknown, field: string): boolean | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (v === true || v === "true" || v === "1") return true;
  if (v === false || v === "false" || v === "0") return false;
  throw invalid(`'${field}' must be a boolean.`);
}

export function parseIsoTimestamp(v: unknown, field: string): Date | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 40) throw invalid(`'${field}' must be an ISO-8601 timestamp.`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(v)) {
    throw invalid(`'${field}' must be an ISO-8601 timestamp.`);
  }
  return d;
}

/** Year + month must be supplied together; returns undefined if both absent. */
export function parseYearMonth(yearRaw: unknown, monthRaw: unknown): YearMonth | undefined {
  const year = parseIntInRange(yearRaw, "year", 2000, 2100);
  const month = parseIntInRange(monthRaw, "month", 1, 12);
  if (year === undefined && month === undefined) return undefined;
  if (year === undefined || month === undefined) throw invalid("'year' and 'month' must be provided together.");
  return { year, month };
}

/** Reject unknown keys to catch typos in admin requests. */
export function assertOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw invalid(`Unknown parameter '${k}'.`);
  }
}

export function queryParams(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) out[k] = v;
  return out;
}

const MAX_BODY_BYTES = 16 * 1024;

/** Parse an optional JSON object body. Empty body => {}. */
export async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) throw invalid("Request body is too large.");
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("Request body must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid("Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}
