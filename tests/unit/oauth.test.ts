import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { SpotifyConfig } from "../../supabase/functions/_shared/config.ts";
import { AppError } from "../../supabase/functions/_shared/errors.ts";
import {
  buildAuthorizeUrl,
  exchangeCode,
  generateState,
  InvalidGrantError,
  isWellFormedState,
  missingScopes,
  parseScopes,
  refreshAccessToken,
} from "../../supabase/functions/_shared/spotify-oauth.ts";
import { stubFetch } from "./helpers.ts";

const cfg: SpotifyConfig = {
  clientId: "client-id-123",
  clientSecret: "client-secret-xyz",
  redirectUri: "https://ref.supabase.co/functions/v1/spotify-callback",
  apiBase: "https://api.spotify.com/v1",
  accountsBase: "https://accounts.spotify.com",
};
const noSleep = { sleep: () => Promise.resolve(), maxRetries: 2 };

Deno.test("oauth state: 256-bit, base64url, unique", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const s = generateState();
    assertEquals(s.length, 43);
    assert(isWellFormedState(s));
    assert(!seen.has(s));
    seen.add(s);
  }
});

Deno.test("oauth state: malformed values are rejected before any DB lookup", () => {
  for (const bad of [undefined, null, "", "short", "a".repeat(44), "a".repeat(42) + "!", 123]) {
    assert(!isWellFormedState(bad));
  }
});

Deno.test("authorize URL contains required params and scopes", () => {
  const u = new URL(buildAuthorizeUrl(cfg, "S".repeat(43)));
  assertEquals(u.origin + u.pathname, "https://accounts.spotify.com/authorize");
  assertEquals(u.searchParams.get("response_type"), "code");
  assertEquals(u.searchParams.get("client_id"), cfg.clientId);
  assertEquals(u.searchParams.get("redirect_uri"), cfg.redirectUri);
  assertEquals(u.searchParams.get("state"), "S".repeat(43));
  assertEquals(
    u.searchParams.get("scope")!.split(" ").sort(),
    ["playlist-modify-private", "user-read-private", "user-read-recently-played"],
  );
  assert(!u.toString().includes(cfg.clientSecret));
});

Deno.test("scope parsing and missing scope detection", () => {
  assertEquals(parseScopes("b a  c"), ["a", "b", "c"]);
  assertEquals(parseScopes(undefined), []);
  assertEquals(missingScopes(["user-read-private"]), ["user-read-recently-played", "playlist-modify-private"]);
  assertEquals(
    missingScopes(["user-read-private", "user-read-recently-played", "playlist-modify-private"]),
    [],
  );
});

Deno.test("code exchange sends Basic auth + form body to the token endpoint", async () => {
  const calls = stubFetch(() => Response.json({ access_token: "A", token_type: "Bearer", expires_in: 3600, refresh_token: "R" }));
  try {
    const t = await exchangeCode(cfg, "the-code", noSleep);
    assertEquals(t.refresh_token, "R");
    const c = calls[0];
    assertEquals(c.url, "https://accounts.spotify.com/api/token");
    assertEquals(c.method, "POST");
    assertEquals(c.headers.get("authorization"), "Basic " + btoa("client-id-123:client-secret-xyz"));
    const body = new URLSearchParams(c.body!);
    assertEquals(body.get("grant_type"), "authorization_code");
    assertEquals(body.get("code"), "the-code");
    assertEquals(body.get("redirect_uri"), cfg.redirectUri);
  } finally {
    calls.restore();
  }
});

Deno.test("token refresh: invalid_grant maps to InvalidGrantError (reauth required)", async () => {
  const calls = stubFetch(() =>
    Response.json({ error: "invalid_grant", error_description: "Invalid refresh token" }, { status: 400 })
  );
  try {
    await assertRejects(() => refreshAccessToken(cfg, "old", noSleep), InvalidGrantError);
    assertEquals(new URLSearchParams(calls[0].body!).get("grant_type"), "refresh_token");
  } finally {
    calls.restore();
  }
});

Deno.test("token refresh: invalid client maps to SPOTIFY_AUTH_FAILED", async () => {
  const calls = stubFetch(() => Response.json({ error: "invalid_client" }, { status: 401 }));
  try {
    const err = await assertRejects(() => refreshAccessToken(cfg, "old", noSleep), AppError);
    assertEquals(err.code, "SPOTIFY_AUTH_FAILED");
  } finally {
    calls.restore();
  }
});

Deno.test("token refresh: malformed success body is rejected", async () => {
  const calls = stubFetch(() => Response.json({ token_type: "Bearer" }));
  try {
    await assertRejects(() => refreshAccessToken(cfg, "old", noSleep), AppError, "authentication failed");
  } finally {
    calls.restore();
  }
});
