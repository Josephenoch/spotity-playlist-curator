import { redactString } from "./errors.ts";

type Level = "debug" | "info" | "warn" | "error";

const SENSITIVE_KEY = /token|secret|password|authorization|api[-_]?key|cookie|^code$|encrypt|^state$|verifier/i;

/** Recursively redact sensitive keys and secret-looking strings. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[REDACTED]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

/**
 * Structured JSON logger. Each line is a single JSON object, which the
 * Supabase log explorer indexes. All fields pass through `redact`.
 */
export function createLogger(base: Record<string, unknown> = {}): Logger {
  const emit = (level: Level, event: string, fields?: Record<string, unknown>) => {
    if (Deno.env.get("LOG_SILENT") === "true") return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...(redact({ ...base, ...fields }) as Record<string, unknown>),
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };
  return {
    debug: (e, f) => emit("debug", e, f),
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f),
    child: (f) => createLogger({ ...base, ...f }),
  };
}
