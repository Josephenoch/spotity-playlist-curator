/**
 * Server-side Supabase client (privileged key, bypasses RLS) plus the small
 * set of data-access helpers shared across functions. Tables are protected
 * by RLS with no anon/authenticated policies, so only this client can read
 * or write application data.
 */
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import { getServiceKey, requireEnv } from "./config.ts";
import { AppError, ErrorCodes } from "./errors.ts";

export type Db = SupabaseClient;

let cached: Db | null = null;

export function getDb(): Db {
  if (cached) return cached;
  cached = createClient(requireEnv("SUPABASE_URL"), getServiceKey(), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "X-Client-Info": "monthly-playlist-curator" } },
  });
  return cached;
}

/** For tests: drop the cached client so new env vars take effect. */
export function resetDbForTests(): void {
  cached = null;
}

interface PgError {
  message: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

/** Throw a sanitised DATABASE_ERROR. The raw DB message is kept for logs only. */
export function dbError(context: string, error: PgError): AppError {
  return new AppError(ErrorCodes.DATABASE_ERROR, "A database error occurred.", 500, {
    context,
    pg_code: error.code,
    pg_message: error.message,
  });
}

/** Unwrap a supabase-js `{ data, error }` result. */
export function unwrap<T>(context: string, result: { data: T | null; error: PgError | null }): T {
  if (result.error) throw dbError(context, result.error);
  return result.data as T;
}

export async function rpc<T>(db: Db, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await db.rpc(fn, args);
  return unwrap<T>(`rpc:${fn}`, result as { data: T | null; error: PgError | null });
}

export interface AppUser {
  id: string;
  spotify_user_id: string;
  display_name: string | null;
  timezone: string;
  created_at: string;
}

/**
 * Resolve which user an administrative request refers to. Single-user mode:
 * if `userId` is omitted and exactly one user exists, use that user.
 */
export async function resolveUser(db: Db, userId?: string): Promise<AppUser> {
  if (userId) {
    const row = unwrap<AppUser | null>(
      "resolveUser.byId",
      await db.from("app_users").select("id,spotify_user_id,display_name,timezone,created_at").eq("id", userId)
        .maybeSingle(),
    );
    if (!row) throw new AppError(ErrorCodes.NOT_FOUND, "User not found.", 404);
    return row;
  }
  const rows = unwrap<AppUser[]>(
    "resolveUser.list",
    await db.from("app_users").select("id,spotify_user_id,display_name,timezone,created_at").order("created_at")
      .limit(2),
  );
  if (rows.length === 0) {
    throw new AppError(ErrorCodes.NO_CONNECTED_USER, "No Spotify account has been connected yet.", 404);
  }
  if (rows.length > 1) {
    throw new AppError(ErrorCodes.USER_ID_REQUIRED, "Multiple users exist; specify 'user_id'.", 400);
  }
  return rows[0];
}

/** Users that currently have usable Spotify credentials (for scheduled jobs). */
export async function listActiveUsers(db: Db): Promise<AppUser[]> {
  const rows = unwrap<(AppUser & { spotify_credentials: unknown })[]>(
    "listActiveUsers",
    await db
      .from("app_users")
      .select("id,spotify_user_id,display_name,timezone,created_at,spotify_credentials!inner(status)")
      .eq("spotify_credentials.status", "active")
      .order("created_at"),
  );
  return rows.map(({ spotify_credentials: _c, ...u }) => u);
}
