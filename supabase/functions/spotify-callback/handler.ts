/**
 * GET /functions/v1/spotify-callback?code=...&state=...   (public)
 *
 * Spotify redirects the browser here. No app credentials are required, but
 * the request is only honoured if `state` matches an unexpired, unused state
 * issued by spotify-connect. On success: tokens are exchanged, encrypted and
 * stored, the profile is saved, and an initial sync runs immediately.
 */
import { getSpotifyConfig } from "../_shared/config.ts";
import { dbError, unwrap } from "../_shared/database.ts";
import { AppError, ErrorCodes } from "../_shared/errors.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { SpotifyApi } from "../_shared/spotify-client.ts";
import { consumeOAuthState, exchangeCode, missingScopes, parseScopes } from "../_shared/spotify-oauth.ts";
import { saveNewCredentials, spotifyForUser } from "../_shared/spotify-token.ts";
import { runSync } from "../_shared/sync.ts";
import { queryParams } from "../_shared/validation.ts";

export const handler = createHandler(
  {
    name: "spotify-callback",
    methods: ["GET"],
    auth: "public",
    rateLimit: { max: 20, windowSeconds: 300 },
  },
  async ({ url, db, log }) => {
    const p = queryParams(url);
    const client = db();

    if (p.error) {
      // User declined (or Spotify error). Still burn the state.
      await consumeOAuthState(client, p.state);
      log.warn("oauth.denied", { spotify_error: String(p.error).slice(0, 64) });
      throw new AppError(ErrorCodes.SPOTIFY_AUTH_DENIED, "Spotify authorization was denied.", 400);
    }
    if (!p.code || !p.state || p.code.length > 2048) {
      throw new AppError(ErrorCodes.VALIDATION_FAILED, "Missing or invalid 'code' or 'state'.", 400);
    }

    // Validate state BEFORE touching the authorization code.
    if (!(await consumeOAuthState(client, p.state))) {
      log.warn("oauth.state_invalid");
      throw new AppError(ErrorCodes.OAUTH_STATE_INVALID, "OAuth state is invalid or expired. Start again.", 400);
    }

    const cfg = getSpotifyConfig();
    let tokens;
    try {
      tokens = await exchangeCode(cfg, p.code);
    } catch (err) {
      log.error("oauth.token_exchange_failed", { error: err });
      throw err instanceof AppError && err.code !== ErrorCodes.SPOTIFY_REAUTH_REQUIRED
        ? err
        : new AppError(ErrorCodes.SPOTIFY_AUTH_FAILED, "Spotify authentication failed.", 502);
    }

    const scopes = parseScopes(tokens.scope);
    const missing = missingScopes(scopes);
    if (missing.length) {
      log.warn("oauth.scopes_missing", { missing });
      throw new AppError(ErrorCodes.SPOTIFY_SCOPES_MISSING, `Required scopes were not granted: ${missing.join(", ")}`, 403);
    }

    const accessToken = tokens.access_token;
    const me = await new SpotifyApi(() => Promise.resolve(accessToken), log).getMe();
    if (!me?.id) throw new AppError(ErrorCodes.SPOTIFY_AUTH_FAILED, "Spotify authentication failed.", 502);

    const user = unwrap<{ id: string; spotify_user_id: string; display_name: string | null; timezone: string }>(
      "app_users.upsert",
      await client
        .from("app_users")
        .upsert({ spotify_user_id: me.id, display_name: me.display_name ?? null }, { onConflict: "spotify_user_id" })
        .select("id,spotify_user_id,display_name,timezone")
        .single(),
    );

    await saveNewCredentials(client, user.id, tokens, scopes);
    const { error: ssErr } = await client.from("sync_state").upsert({ user_id: user.id }, {
      onConflict: "user_id",
      ignoreDuplicates: true,
    });
    if (ssErr) throw dbError("sync_state.init", ssErr);

    log.info("oauth.connected", { user_id: user.id, spotify_user_id: me.id, scopes });

    // Start collecting immediately. A failure here doesn't undo the connection.
    const initialSync = await runSync(client, user, "oauth_callback", spotifyForUser(client, user.id, log), log);

    return ok({
      connected: true,
      user_id: user.id,
      spotify_user_id: user.spotify_user_id,
      display_name: user.display_name,
      timezone: user.timezone,
      scopes,
      initial_sync: initialSync,
    });
  },
);
