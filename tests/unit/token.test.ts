import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { SpotifyConfig } from "../../supabase/functions/_shared/config.ts";
import { Db } from "../../supabase/functions/_shared/database.ts";
import { decrypt, encrypt, generateKey, getEncryptionKey } from "../../supabase/functions/_shared/encryption.ts";
import { createLogger } from "../../supabase/functions/_shared/logger.ts";
import { InvalidGrantError } from "../../supabase/functions/_shared/spotify-oauth.ts";
import {
  Credentials,
  createTokenProvider,
  needsRefresh,
  refreshAndStore,
  refreshTokenExpiresAt,
} from "../../supabase/functions/_shared/spotify-token.ts";
import { stubFetch, withEnv } from "./helpers.ts";

const cfg: SpotifyConfig = {
  clientId: "id",
  clientSecret: "secret",
  redirectUri: "https://x/cb",
  apiBase: "https://api.spotify.com/v1",
  accountsBase: "https://accounts.spotify.com",
};
const log = createLogger();
const retry = { sleep: () => Promise.resolve(), maxRetries: 1 };

/** Minimal in-memory stand-in for the spotify_credentials table. */
function fakeDb(row: Record<string, unknown> | null) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    from: () => ({
      update: (patch: Record<string, unknown>) => ({
        eq: () => {
          updates.push(patch);
          if (row) Object.assign(row, patch);
          return Promise.resolve({ error: null });
        },
      }),
      select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: row, error: null }) }) }),
    }),
  } as unknown as Db;
  return { db, updates };
}

Deno.test("needsRefresh: refreshes within the 5-minute skew window", () => {
  const now = new Date("2027-01-01T12:00:00Z");
  assert(needsRefresh(new Date("2027-01-01T11:00:00Z"), now), "expired");
  assert(needsRefresh(new Date("2027-01-01T12:04:59Z"), now), "about to expire");
  assert(needsRefresh(new Date("2027-01-01T12:05:00Z"), now), "exactly at skew");
  assert(!needsRefresh(new Date("2027-01-01T12:05:01Z"), now), "still valid");
});

Deno.test("refresh token lifetime estimate is ~6 months after authorization", () => {
  assertEquals(refreshTokenExpiresAt(new Date("2027-01-01T00:00:00Z")).toISOString(), "2027-07-02T00:00:00.000Z");
});

const creds = (): Credentials => ({
  userId: "u1",
  accessToken: "old-access",
  refreshToken: "old-refresh",
  expiresAt: new Date(0),
  scopes: [],
  status: "active",
});

Deno.test("refreshAndStore: encrypts new access token, keeps refresh token when not rotated", async () => {
  await withEnv({ TOKEN_ENCRYPTION_KEY: generateKey() }, async () => {
    const { db, updates } = fakeDb({});
    const calls = stubFetch(() => Response.json({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 }));
    try {
      const now = new Date("2027-01-01T00:00:00Z");
      const out = await refreshAndStore(db, creds(), cfg, log, retry, () => now);
      assertEquals(out.accessToken, "new-access");
      assertEquals(out.refreshToken, "old-refresh");
      assertEquals(out.expiresAt.toISOString(), "2027-01-01T01:00:00.000Z");
      const u = updates[0];
      assert(!("refresh_token_encrypted" in u));
      assert(!JSON.stringify(u).includes("new-access"), "plaintext token persisted");
      assertEquals(
        await decrypt(u.access_token_encrypted as string, await getEncryptionKey(), "spotify:u1:access"),
        "new-access",
      );
    } finally {
      calls.restore();
    }
  });
});

Deno.test("refreshAndStore: stores rotated refresh token", async () => {
  await withEnv({ TOKEN_ENCRYPTION_KEY: generateKey() }, async () => {
    const { db, updates } = fakeDb({});
    const calls = stubFetch(() =>
      Response.json({ access_token: "a2", token_type: "Bearer", expires_in: 3600, refresh_token: "r2" })
    );
    try {
      const out = await refreshAndStore(db, creds(), cfg, log, retry);
      assertEquals(out.refreshToken, "r2");
      assertEquals(
        await decrypt(updates[0].refresh_token_encrypted as string, await getEncryptionKey(), "spotify:u1:refresh"),
        "r2",
      );
    } finally {
      calls.restore();
    }
  });
});

Deno.test("refreshAndStore: invalid_grant marks credentials reauth_required", async () => {
  await withEnv({ TOKEN_ENCRYPTION_KEY: generateKey() }, async () => {
    const { db, updates } = fakeDb({});
    const calls = stubFetch(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    try {
      await assertRejects(() => refreshAndStore(db, creds(), cfg, log, retry), InvalidGrantError);
      assertEquals(updates[0].status, "reauth_required");
    } finally {
      calls.restore();
    }
  });
});

Deno.test("token provider: valid token used as-is; expired token refreshed once", async () => {
  await withEnv({ TOKEN_ENCRYPTION_KEY: generateKey() }, async () => {
    const key = await getEncryptionKey();
    const now = new Date("2027-01-01T12:00:00Z");
    const row = {
      user_id: "u1",
      access_token_encrypted: await encrypt("valid-access", key, "spotify:u1:access"),
      refresh_token_encrypted: await encrypt("r", key, "spotify:u1:refresh"),
      expires_at: "2027-01-01T12:30:00Z",
      scopes: [],
      status: "active",
    };
    const { db } = fakeDb(row);
    const calls = stubFetch(() => Response.json({ access_token: "refreshed", token_type: "Bearer", expires_in: 3600 }));
    try {
      const fresh = createTokenProvider(db, "u1", log, { cfg, retry, now: () => now });
      assertEquals(await fresh(false), "valid-access");
      assertEquals(calls.length, 0);

      row.expires_at = "2027-01-01T12:02:00Z"; // inside skew window
      const expiring = createTokenProvider(db, "u1", log, { cfg, retry, now: () => now });
      assertEquals(await expiring(false), "refreshed");
      assertEquals(await expiring(false), "refreshed");
      assertEquals(calls.length, 1, "should not refresh again while new token is valid");
    } finally {
      calls.restore();
    }
  });
});
