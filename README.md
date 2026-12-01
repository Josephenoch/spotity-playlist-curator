# Spotify Monthly Listening Tracker

A backend-only app that runs entirely on Supabase. Every 30 minutes it collects your Spotify listening history. On the
2nd of each month it creates a **private** playlist of your 30 most-played tracks from the previous calendar month,
named like `January 2027 | Top 30`.

There is no frontend and no separate server. The app is made of Supabase Postgres, Edge Functions (Deno/TypeScript),
pg_cron + pg_net, and Vault.

---

## 1. Overview

| Capability | Where |
| --- | --- |
| Spotify OAuth (Authorization Code Flow, server-side) | `spotify-connect`, `spotify-callback`, `spotify-disconnect` |
| Encrypted token storage (AES-256-GCM) + automatic refresh | `_shared/encryption.ts`, `_shared/spotify-token.ts` |
| Listening collector (every 30 min, 2-min overlap, deduplicated) | `spotify-sync`, `_shared/sync.ts`, `complete_sync_run()` |
| Monthly ranking in SQL (timezone-aware) | `get_monthly_top_tracks()`, `get_monthly_stats()` |
| Idempotent playlist generation with crash recovery | `generate-monthly-playlist`, `_shared/playlist.ts`, `claim_monthly_playlist()` |
| Read APIs + operational status | `get-*`, `sync-status`, `health-check` |

## 2. Architecture

```
pg_cron ──(*/30)──► pg_net ──x-cron-secret──► spotify-sync ──────────────┐
pg_cron ──(0 1 2 * *)─► pg_net ─────────────► generate-monthly-playlist ─┤
                                                                        ▼
you (curl, x-api-key) ──► admin Edge Functions ──► _shared/* ──► Spotify Web API
browser ──► Spotify consent ──► spotify-callback (state-validated)        │
                                         │                               │
                                         ▼                               │
                     Postgres (RLS on, service role only) ◄──────────────┘
           app_users · spotify_credentials (ciphertext) · tracks · listening_events
           monthly_playlists · sync_runs · sync_state · oauth_states · job_locks · rate_limits
```

**Correctness guarantees and where they come from:**

- **No duplicate plays:** `UNIQUE (user_id, spotify_track_id, played_at)` plus `ON CONFLICT DO NOTHING`.
- **Atomic sync:** `complete_sync_run()` upserts tracks, inserts events, advances the checkpoint, closes the run and
  releases the lock in one transaction. If any page fails, nothing is written and the checkpoint stays where it was.
- **No concurrent syncs:** a lease lock in `job_locks` (`sync:<user_id>`, 5-minute TTL). A crashed worker's lease
  expires and the next run takes it over.
- **No duplicate playlists:**
  - `claim_monthly_playlist()` uses a row lock plus a lease.
  - The Spotify playlist id is saved *before* tracks are added.
  - Retries replace the items (`PUT`, idempotent) and never create a second playlist.
  - If the id was never saved, the retry finds the orphaned playlist by its exact name, description and owner, and
    reuses it.
- **Ranking:** `make_timestamptz(y, m, 1, 0,0,0, user_tz)` computes the month boundaries, so months follow the user's
  own calendar, including DST.

## 3. Prerequisites

- Supabase CLI ≥ 2.x (tested with **3.4.0**): `brew install supabase/tap/supabase`
- Deno 2.x (tested with **2.9.8**): `brew install deno`
- Docker Desktop, running, with ~10 GB free disk (local stack only)
- A Supabase project (free tier works)
- A Spotify account. **Spotify Premium is required for the app owner** (Development Mode, Feb 2026 rules).

## 4. Spotify Developer Dashboard setup

1. Go to <https://developer.spotify.com/dashboard> and click **Create app**.
2. Set **APIs used** to *Web API*.
3. Add the redirect URIs (see §5) and save.
4. Copy the **Client ID** and **Client Secret** into your env file (see §7).
5. Under **User Management**, add your own Spotify account email. In Development Mode, only allow-listed users (max
   **5**) can authorize the app.

Development Mode restrictions (Spotify, Feb 2026): the app owner needs Premium, each developer gets one Dev Mode client
ID, and each client ID allows up to 5 authorized users. If the owner's Premium lapses, the app stops working. This
project does not try to work around any of these limits.

## 5. OAuth redirect configuration

Register the redirect URIs below exactly. Spotify requires HTTPS, except for loopback addresses:

| Environment | Redirect URI |
| --- | --- |
| Production | `https://<project-ref>.supabase.co/functions/v1/spotify-callback` |
| Local | `http://127.0.0.1:54321/functions/v1/spotify-callback` |

`SPOTIFY_REDIRECT_URI` must match one of them character for character.

## 6. Supabase project setup

```bash
supabase login                                 # opens the browser
supabase link --project-ref <project-ref>      # asks for the DB password
```

`pg_cron`, `pg_net` and Vault are enabled by the migrations. Nothing needs to be toggled in the dashboard.

## 7. Environment variables

| Variable | Local (`supabase/functions/.env`) | Production (`supabase secrets set`) | Notes |
| --- | --- | --- | --- |
| `SPOTIFY_CLIENT_ID` | ✔ | ✔ | Dashboard |
| `SPOTIFY_CLIENT_SECRET` | ✔ | ✔ | Never returned or logged |
| `SPOTIFY_REDIRECT_URI` | ✔ (local URI) | ✔ (prod URI) | See §5 |
| `TOKEN_ENCRYPTION_KEY` | ✔ | ✔ | 32 random bytes, base64url. Never stored in Postgres |
| `APP_API_KEY` | ✔ | ✔ | ≥ 32 chars; admin `x-api-key` header |
| `CRON_SECRET` | ✔ | ✔ | ≥ 32 chars; must equal Vault `cron_secret` |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEYS` | auto | auto | Injected by Supabase. `SUPABASE_*` names are reserved, so don't set them |

Generate the three random secrets with:

```bash
deno task gen-secrets
```

Keep real values only in git-ignored files (`supabase/functions/.env`, `supabase/.env.production`). Never prefix them
with `NEXT_PUBLIC_` or anything similar.

## 8. Local development

```bash
cp .env.example supabase/functions/.env   # fill in (local redirect URI)
supabase start                            # Postgres, API, Edge Runtime (Docker)
supabase functions serve                  # serves all functions with the .env above
```

To run cron locally, set the Vault secrets to the local gateway as seen from inside the DB container:

```bash
psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" \
  -v project_url="http://host.docker.internal:54321" -v cron_secret="$CRON_SECRET" -f scripts/setup-cron.sql
```

## 9. Database migrations

| File | Contents |
| --- | --- |
| `20261201000001_initial_schema.sql` | Tables, `updated_at` triggers, timezone validation |
| `20261201000002_indexes_and_constraints.sql` | Unique/check constraints, indexes |
| `20261201000003_rls_policies.sql` | RLS on every table, no anon/authenticated access |
| `20261201000004_ranking_functions.sql` | Locks, OAuth state, rate limiting, atomic sync, ranking, stats, playlist claim |
| `20261201000005_cron_jobs.sql` | `pg_cron`/`pg_net`, `private.invoke_edge_function`, both jobs, `get_cron_jobs()` |

```bash
supabase db push --dry-run    # review
supabase db push              # apply to the linked project
supabase migration list       # verify local vs remote
```

## 10. Edge Function deployment

```bash
supabase secrets set --env-file supabase/.env.production
supabase secrets list                       # names + digests only
supabase functions deploy                   # deploys all functions; verify_jwt settings come from config.jsonc
supabase functions list
```

## 11. Cron configuration

| Job | Schedule (UTC) | Calls |
| --- | --- | --- |
| `spotify-sync-every-30-min` | `*/30 * * * *` | `spotify-sync` |
| `monthly-playlist-generation` | `0 1 2 * *` (02:00 Africa/Lagos) | `generate-monthly-playlist` |

The migration creates both jobs. At run time they read two Vault secrets, so no secret ever appears in SQL, `cron.job`
or Git. Set the secrets once:

```bash
psql "$SUPABASE_DB_URL" -v project_url="https://<ref>.supabase.co" -v cron_secret="$CRON_SECRET" \
  -f scripts/setup-cron.sql
```

`SUPABASE_DB_URL` is in Dashboard → Connect → *Session pooler*. You can also paste the SQL into the SQL editor instead.

Inspect or trigger the jobs manually:

```sql
select * from public.get_cron_jobs();
select private.invoke_edge_function('spotify-sync');
select status_code, left(content::text, 200) from net._http_response order by created desc limit 5;
```

The generation function works out the previous month in each user's timezone. It is idempotent: a re-run for a
completed month is a no-op. A failed month stays `failed` and can be retried manually (§12).

## 12. API

The base URL is `https://<ref>.supabase.co/functions/v1`. Every response uses the same envelope:

```json
{ "success": true, "data": { }, "error": null }
{ "success": false, "data": null, "error": { "code": "SPOTIFY_AUTH_FAILED", "message": "…", "request_id": "…" } }
```

### Authentication

| Class | How | Endpoints |
| --- | --- | --- |
| Public | none (rate limited per IP) | `spotify-callback` (protected by single-use OAuth state), `health-check` |
| Admin | header `x-api-key: $APP_API_KEY` | `spotify-connect`, `spotify-disconnect`, `get-*`, `sync-status`, plus manual `spotify-sync` / `generate-monthly-playlist` |
| Cron | header `x-cron-secret: $CRON_SECRET` | `spotify-sync`, `generate-monthly-playlist` |

Why `verify_jwt = false` is set per function: none of the callers here (Spotify's browser redirect, pg_net, your curl)
hold a Supabase Auth user JWT, and the new `sb_secret_` keys aren't JWTs either. So the gateway check is replaced by a
**mandatory** in-code check: `createHandler` requires an explicit `auth` mode. Secrets are compared in constant time.
After 10 failed attempts from one IP within 5 minutes, that IP gets `429`. The cron secret is not accepted on
admin-only endpoints.

```bash
export BASE=https://<ref>.supabase.co/functions/v1 KEY=<APP_API_KEY>
```

| Method & path | Params | curl |
| --- | --- | --- |
| `GET /spotify-connect` | — | `curl -s -H "x-api-key: $KEY" $BASE/spotify-connect` → open `data.authorize_url` |
| `GET /spotify-callback` | `code`, `state` (from Spotify) | Browser only |
| `POST /spotify-disconnect` | `{user_id?, delete_history?}` | `curl -s -X POST -H "x-api-key: $KEY" -d '{}' $BASE/spotify-disconnect` |
| `POST /spotify-sync` | `{user_id?}` | `curl -s -X POST -H "x-api-key: $KEY" -d '{}' $BASE/spotify-sync` |
| `POST /generate-monthly-playlist` | `{year?, month?, force?, user_id?}` (default: previous month) | `curl -s -X POST -H "x-api-key: $KEY" -d '{"year":2026,"month":11}' $BASE/generate-monthly-playlist` |
| `GET /get-monthly-stats` | `year`, `month` (default current) | `curl -s -H "x-api-key: $KEY" "$BASE/get-monthly-stats?year=2026&month=11"` |
| `GET /get-top-tracks` | `year`, `month`, `limit` (1–100, default 30) | `curl -s -H "x-api-key: $KEY" "$BASE/get-top-tracks?year=2026&month=11"` |
| `GET /get-listening-history` | `limit` (1–200), `cursor`, `from`, `to` | `curl -s -H "x-api-key: $KEY" "$BASE/get-listening-history?limit=50"` |
| `GET /get-playlists` | `limit` (1–120) | `curl -s -H "x-api-key: $KEY" $BASE/get-playlists` |
| `GET /sync-status` | — | `curl -s -H "x-api-key: $KEY" $BASE/sync-status` |
| `GET /health-check` | — | `curl -s $BASE/health-check` |

`user_id` is optional everywhere: in single-user mode the only user is picked automatically.

Status codes: `400` validation / month not finished, `401` unauthenticated, `404` no user, `405` wrong method, `409` sync
or generation already running / reauth required, `429` rate limited, `502`/`503` Spotify failures.

`sync-status` returns:

- `collection_health` (`healthy | degraded | stale | never_synced | reauth_required | disconnected`)
- Spotify connection details, including the estimated refresh-token expiry
- Last successful and last attempted sync, plus consecutive failures
- The 5 most recent errors and suspected collection gaps
- Recorded event count and the latest playlist
- Next expected sync and next monthly generation
- Cron job state

It never returns tokens or secrets.

## 13. Testing

```bash
deno task test:unit           # pure logic, no network/DB (60 tests)
supabase start                # integration tests need the local stack
deno task test:integration    # runs handlers in-process against local Postgres + a mock Spotify server
```

- **Unit tests:** OAuth state generation and validation, AES-GCM (round-trip, AAD binding, tamper, wrong key), token
  refresh (proactive and on 401, rotation, `invalid_grant`), normalization and in-batch dedupe, pagination and the
  failed-page abort, gap heuristic, Lagos/DST month boundaries, top-30 selection, playlist naming, response envelope,
  log redaction, caller separation.
- **Integration tests:**
  - Full OAuth callback, including replayed, expired and unknown state, denial, and missing scopes.
  - Event insertion, DB-level duplicate rejection, overlap handling, checkpoint safety on a failed page, 429 retry,
    concurrent-sync locking, and refresh/reauth.
  - SQL ranking with Lagos boundaries and tie-breaks.
  - Playlist generation, idempotency, `force`, empty month, partial-failure recovery, orphan adoption, a deleted
    playlist, unavailable tracks, and concurrent generation.
  - Cron and admin auth, RLS (anon key can read nothing), and the cron schedule.
- **No real Spotify calls:** every test uses fixtures (`tests/fixtures`) and `tests/integration/mock-spotify.ts`.
- **Local only:** the integration harness refuses to run against a non-localhost database.

## 14. Production deployment

```bash
supabase login
supabase link --project-ref <ref>
supabase db push
supabase secrets set --env-file supabase/.env.production
supabase functions deploy
psql "$SUPABASE_DB_URL" -v project_url=https://<ref>.supabase.co -v cron_secret="$CRON_SECRET" -f scripts/setup-cron.sql
SUPABASE_URL=https://<ref>.supabase.co APP_API_KEY=$KEY deno task verify
# connect Spotify: open data.authorize_url from spotify-connect, approve, then
SUPABASE_URL=https://<ref>.supabase.co APP_API_KEY=$KEY deno task verify --sync
curl -s -X POST -H "x-api-key: $KEY" -d '{}' $BASE/generate-monthly-playlist   # previous month
```

## 15. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `INVALID_CLIENT: Invalid redirect URI` on Spotify | `SPOTIFY_REDIRECT_URI` doesn't exactly match the dashboard |
| Spotify says the user is not registered / 403 on `/me` | Add your account under *User Management*; owner needs Premium |
| `OAUTH_STATE_INVALID` | States are single-use and expire after 10 min. Call `spotify-connect` again |
| `CONFIG_ERROR` (500) | A secret is missing or too short. Check `supabase secrets list` |
| `SPOTIFY_REAUTH_REQUIRED` | Refresh token revoked or older than ~6 months. Reconnect via `spotify-connect` |
| `collection_health: stale` | No successful sync for > 2 h. Check `recent_errors` and `get_cron_jobs()` |
| Cron does nothing | Vault secrets missing: `select name from vault.secrets`. Check `net._http_response` for 401 (cron secret mismatch) |
| Playlist `failed` | See `error_message` in `get-playlists`, fix, then re-run `generate-monthly-playlist` for that month; it resumes the same playlist |
| `supabase start` fails pulling images | Docker needs disk space (~10 GB) |

## 16. Security considerations

- **Tokens:** encrypted with AES-256-GCM, a random 96-bit IV, and AAD (`spotify:<user_id>:<field>`) so ciphertexts
  can't be swapped between rows. The key lives only in Edge Function secrets.
- **OAuth state:** 256-bit, stored only as a SHA-256 hash, single-use (atomic delete), 10-minute TTL, and validated
  before the code exchange.
- **Database access:** RLS is enabled and forced on all tables, with no anon/authenticated policies. Table and function
  privileges are revoked from `anon` and `authenticated`, and every function is `SECURITY DEFINER` with an empty
  `search_path`.
- **No leaks in responses or logs:**
  - Unknown errors become a generic `INTERNAL_ERROR`.
  - Logs are structured JSON with key- and pattern-based redaction (tokens, Basic/Bearer, JWTs, `sb_secret_`).
  - Following Spotify `next` links is restricted to the Spotify API origin, so the bearer token can't be sent
    elsewhere.
- **Known trade-off:** `pg_net` stores request headers, including `x-cron-secret`, in `net.http_request_queue` while a
  request is pending. Only privileged DB roles can read it. Rotate `CRON_SECRET` (Edge secret + Vault) if a DB role is
  compromised.
- **Disconnecting:** Spotify has no token-revocation API. `spotify-disconnect` deletes the local tokens; also remove the
  app at <https://www.spotify.com/account/apps/>.

## 17. Known Spotify API limitations

- **Recently played history is limited.** `GET /me/player/recently-played` returns at most 50 items per request and
  only a short recent window, and it doesn't support podcasts. If the collector is down (or you play more than about
  50 tracks between successful polls, roughly 2.5–3 hours of continuous listening), **those plays are lost
  permanently**. The app can't fully guarantee historical coverage. It does *detect* likely gaps (`gap_suspected` on
  `sync_runs`, surfaced in `sync-status`).
- **No historical backfill.** Collection starts when you connect. Older history is not available through the API.
- **Play counting.** One recently-played event counts as one play. Spotify doesn't report how long you listened;
  `total_listening_ms_estimate` just sums track durations.
- **Refresh tokens expire about 6 months after authorization**, and refreshing doesn't extend them. Reconnect before
  `refresh_token_expires_at_estimate` in `sync-status`.
- **Development Mode:** Premium owner, ≤ 5 allow-listed users, and Spotify may change endpoint access for Dev Mode
  apps. Playlists use the current `POST /me/playlists` and `POST|PUT /playlists/{id}/items` endpoints (not the
  deprecated `/tracks` variants).
- **Rate limits:** 429 responses are retried with `Retry-After` (fail fast if it's > 30 s), and 5xx/network errors use
  exponential backoff with jitter.
