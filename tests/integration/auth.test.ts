import { assert, assertEquals } from "jsr:@std/assert@1";
import { handler as generate } from "../../supabase/functions/generate-monthly-playlist/handler.ts";
import { handler as history } from "../../supabase/functions/get-listening-history/handler.ts";
import { handler as stats } from "../../supabase/functions/get-monthly-stats/handler.ts";
import { handler as playlists } from "../../supabase/functions/get-playlists/handler.ts";
import { handler as top } from "../../supabase/functions/get-top-tracks/handler.ts";
import { handler as health } from "../../supabase/functions/health-check/handler.ts";
import { handler as callback } from "../../supabase/functions/spotify-callback/handler.ts";
import { handler as connect } from "../../supabase/functions/spotify-connect/handler.ts";
import { handler as disconnect } from "../../supabase/functions/spotify-disconnect/handler.ts";
import { handler as sync } from "../../supabase/functions/spotify-sync/handler.ts";
import { handler as status } from "../../supabase/functions/sync-status/handler.ts";
import { itest } from "./flows.ts";
import { API_KEY, call, CRON_SECRET, json } from "./setup.ts";

type H = (r: Request) => Promise<Response>;
const ADMIN_ONLY: [string, H, string][] = [
  ["spotify-connect", connect, "GET"],
  ["spotify-disconnect", disconnect, "POST"],
  ["get-monthly-stats", stats, "GET"],
  ["get-listening-history", history, "GET"],
  ["get-top-tracks", top, "GET"],
  ["get-playlists", playlists, "GET"],
  ["sync-status", status, "GET"],
];
const ADMIN_OR_CRON: [string, H, string][] = [
  ["spotify-sync", sync, "POST"],
  ["generate-monthly-playlist", generate, "POST"],
];

itest("admin API: every protected endpoint rejects missing/invalid credentials", async () => {
  for (const [name, h, method] of [...ADMIN_ONLY, ...ADMIN_OR_CRON]) {
    const variants: Record<string, string>[] = [{}, { "x-api-key": "wrong-key" }, { "x-api-key": API_KEY + "x" }, { authorization: `Bearer ${API_KEY}` }];
    for (const headers of variants) {
      const res = await call(h, { method, path: name, headers });
      assertEquals(res.status, 401, `${name} with ${JSON.stringify(headers)}`);
      const body = await json(res);
      assertEquals(body.success, false);
      assertEquals(body.error.code, "UNAUTHORIZED");
    }
  }
});

itest("cron auth: cron secret is rejected by admin-only endpoints", async () => {
  for (const [name, h, method] of ADMIN_ONLY) {
    const res = await call(h, { method, path: name, cron: true });
    assertEquals(res.status, 401, name);
  }
});

itest("cron auth: cron secret accepted by scheduled endpoints, wrong secret rejected", async () => {
  for (const [name, h] of ADMIN_OR_CRON) {
    const ok = await call(h, { method: "POST", path: name, cron: true, body: {} });
    assertEquals(ok.status, 200, name);
    assertEquals((await json(ok)).data.users, 0);
    const bad = await call(h, { method: "POST", path: name, headers: { "x-cron-secret": CRON_SECRET.slice(1) } });
    assertEquals(bad.status, 401, name);
  }
});

itest("admin auth: valid API key is accepted", async () => {
  const res = await call(connect, { admin: true });
  assertEquals(res.status, 200);
  const body = await json(res);
  assert(body.data.authorize_url.includes("/authorize?"));
  // endpoints needing a user report a clear 404 when nothing is connected
  const st = await call(status, { admin: true });
  assertEquals(st.status, 404);
  assertEquals((await json(st)).error.code, "NO_CONNECTED_USER");
});

itest("public endpoints: callback and health need no credentials", async () => {
  const cb = await call(callback, {});
  assertEquals(cb.status, 400); // validation, not 401
  const h = await call(health, {});
  assertEquals(h.status, 200);
  const body = await json(h);
  assertEquals(body.data.status, "ok");
  assertEquals(body.data.database, "ok");
  const text = JSON.stringify(body);
  assert(!/key|secret|token/i.test(text.replace(/configuration/, "")));
});

itest("method not allowed → 405 with Allow header", async () => {
  const res = await call(sync, { method: "GET", admin: true });
  assertEquals(res.status, 405);
  assertEquals(res.headers.get("allow"), "POST");
});

itest("brute force: repeated auth failures are rate limited (429)", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    statuses.push((await call(status, { headers: { "x-api-key": "guess-" + i } })).status);
  }
  assertEquals(statuses.slice(0, 10), new Array(10).fill(401));
  assertEquals(statuses[10], 429);
  assertEquals(statuses[11], 429);
});

itest("validation: unknown params and bad values are rejected with 400", async () => {
  const r1 = await call(top, { admin: true, query: { month: "13", year: "2026" } });
  assertEquals(r1.status, 400);
  const r2 = await call(top, { admin: true, query: { yaer: "2026" } });
  assertEquals((await json(r2)).error.code, "VALIDATION_FAILED");
  const r3 = await call(sync, { admin: true, method: "POST", headers: { "content-type": "application/json" }, body: [] as any });
  assertEquals(r3.status, 400);
  const r4 = await call(history, { admin: true, query: { cursor: "not-a-cursor" } });
  assertEquals(r4.status, 400);
});
