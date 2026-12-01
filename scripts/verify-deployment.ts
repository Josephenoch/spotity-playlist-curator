/**
 * Post-deployment verification against the live project. Read-only except
 * for the optional manual sync (--sync).
 *
 *   SUPABASE_URL=https://<ref>.supabase.co APP_API_KEY=... \
 *     deno task verify [--sync]
 *
 * Checks: every function is deployed and reachable, public endpoints are
 * public, protected endpoints reject unauthenticated calls, admin endpoints
 * accept the API key, sync status / cron configuration look healthy.
 */
const base = Deno.env.get("SUPABASE_URL")?.replace(/\/+$/, "");
const apiKey = Deno.env.get("APP_API_KEY");
if (!base || !apiKey) {
  console.error("Set SUPABASE_URL and APP_API_KEY.");
  Deno.exit(2);
}
const runSync = Deno.args.includes("--sync");

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail = "") => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};

async function req(fn: string, init: RequestInit & { admin?: boolean } = {}) {
  const headers = new Headers(init.headers);
  if (init.admin) headers.set("x-api-key", apiKey!);
  const res = await fetch(`${base}/functions/v1/${fn}`, { ...init, headers });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON (e.g. gateway 404 for an undeployed function)
  }
  return { status: res.status, body };
}

const PROTECTED: [string, string][] = [
  ["spotify-connect", "GET"],
  ["spotify-disconnect", "POST"],
  ["spotify-sync", "POST"],
  ["generate-monthly-playlist", "POST"],
  ["get-monthly-stats", "GET"],
  ["get-listening-history", "GET"],
  ["get-top-tracks", "GET"],
  ["get-playlists", "GET"],
  ["sync-status", "GET"],
];

// 1. Health (public)
const health = await req("health-check");
record(
  "health-check reachable and healthy",
  health.status === 200 && health.body?.data?.status === "ok",
  `HTTP ${health.status} ${JSON.stringify(health.body?.data ?? health.body?.error ?? null)}`,
);

// 2. Callback is public (validation error, not auth error)
const cb = await req("spotify-callback");
record("spotify-callback is public and validates input", cb.status === 400, `HTTP ${cb.status}`);

// 3. Protected endpoints reject anonymous callers and are deployed (our JSON error, not gateway 404)
for (const [fn, method] of PROTECTED) {
  const r = await req(fn, { method });
  record(
    `${fn} deployed & rejects unauthenticated`,
    r.status === 401 && r.body?.error?.code === "UNAUTHORIZED",
    `HTTP ${r.status}`,
  );
}

// 4. Admin access works
const connect = await req("spotify-connect", { admin: true });
record(
  "spotify-connect returns an authorize URL with the admin key",
  connect.status === 200 && typeof connect.body?.data?.authorize_url === "string",
  connect.body?.data?.redirect_uri ? `redirect_uri=${connect.body.data.redirect_uri}` : `HTTP ${connect.status}`,
);

const status = await req("sync-status", { admin: true });
if (status.status === 404 && status.body?.error?.code === "NO_CONNECTED_USER") {
  record("sync-status", true, "no Spotify account connected yet — open the authorize URL above");
} else {
  const d = status.body?.data;
  record("sync-status", status.status === 200, `health=${d?.collection_health} events=${d?.recorded_events}`);
  const jobs: any[] = Array.isArray(d?.cron_jobs) ? d.cron_jobs : [];
  const sync = jobs.find((j) => j.jobname === "spotify-sync-every-30-min");
  const gen = jobs.find((j) => j.jobname === "monthly-playlist-generation");
  record("cron: spotify-sync scheduled */30 * * * *", sync?.schedule === "*/30 * * * *" && sync?.active === true);
  record("cron: monthly generation scheduled 0 1 2 * *", gen?.schedule === "0 1 2 * *" && gen?.active === true);
  if (sync?.last_run_status) record("cron: last sync job run", sync.last_run_status === "succeeded", sync.last_run_status);

  if (runSync) {
    const s = await req("spotify-sync", { method: "POST", admin: true, body: "{}" });
    record(
      "manual sync",
      s.status === 200 && s.body?.data?.status === "succeeded",
      `HTTP ${s.status} inserted=${s.body?.data?.events_inserted ?? "-"} ${s.body?.error?.code ?? ""}`,
    );
  }
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
Deno.exit(failed.length ? 1 : 0);
