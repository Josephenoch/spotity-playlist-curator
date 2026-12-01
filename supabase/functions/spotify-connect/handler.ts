/**
 * GET /functions/v1/spotify-connect            (admin: x-api-key)
 * Creates a single-use OAuth state and returns the Spotify authorization URL.
 * Open `authorize_url` in a browser to connect the account.
 */
import { getSpotifyConfig } from "../_shared/config.ts";
import { createHandler } from "../_shared/handler.ts";
import { ok } from "../_shared/responses.ts";
import { buildAuthorizeUrl, createOAuthState } from "../_shared/spotify-oauth.ts";

export const handler = createHandler(
  { name: "spotify-connect", methods: ["GET"], auth: "admin" },
  async ({ db, log }) => {
    const cfg = getSpotifyConfig();
    const { state, expiresAt } = await createOAuthState(db());
    log.info("oauth.state_created", { expires_at: expiresAt.toISOString() });
    return ok({
      authorize_url: buildAuthorizeUrl(cfg, state),
      state_expires_at: expiresAt.toISOString(),
      redirect_uri: cfg.redirectUri,
    });
  },
);
