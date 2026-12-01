/**
 * In-process mock of the Spotify Accounts + Web API endpoints used by the
 * app. No real Spotify calls are ever made by the test suite.
 */
import type { PlayHistoryItem, SpotifyPlaylist } from "../../supabase/functions/_shared/spotify-client.ts";
import { spotifyId } from "../fixtures/spotify.ts";

export interface MockRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  body: any;
  auth: string | null;
}

interface Failure {
  method: string;
  path: RegExp;
  status: number;
  times: number; // Infinity for persistent
  headers?: Record<string, string>;
}

interface MockPlaylist extends SpotifyPlaylist {
  items: string[];
}

export class MockSpotify {
  private server!: Deno.HttpServer;
  baseUrl = "";
  requests: MockRequest[] = [];

  me = { id: "mock-user-1", display_name: "Mock Listener" };
  validCodes = new Set<string>(["valid-code"]);
  grantedScope = "user-read-private user-read-recently-played playlist-modify-private";
  refreshTokenValid = true;
  rotateRefreshToken = false;
  accessTokens = new Set<string>();
  history: PlayHistoryItem[] = [];
  pageLimit = 50;
  /** Spotify only keeps a limited recent window; simulate it. */
  retain = Infinity;
  playlists = new Map<string, MockPlaylist>();
  failures: Failure[] = [];
  private counter = 0;

  start(): void {
    this.server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, (req) => this.handle(req));
    const addr = this.server.addr as Deno.NetAddr;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    await this.server.shutdown();
  }

  reset(): void {
    this.requests = [];
    this.me = { id: "mock-user-1", display_name: "Mock Listener" };
    this.validCodes = new Set(["valid-code"]);
    this.grantedScope = "user-read-private user-read-recently-played playlist-modify-private";
    this.refreshTokenValid = true;
    this.rotateRefreshToken = false;
    this.accessTokens.clear();
    this.history = [];
    this.pageLimit = 50;
    this.retain = Infinity;
    this.playlists.clear();
    this.failures = [];
  }

  /** Inject a failure for matching requests. */
  fail(method: string, path: RegExp, status: number, times = Infinity, headers?: Record<string, string>): void {
    this.failures.push({ method, path, status, times, headers });
  }

  issueAccessToken(): string {
    const t = `mock-access-${++this.counter}-${crypto.randomUUID()}`;
    this.accessTokens.add(t);
    return t;
  }

  addPlaylist(p: Partial<MockPlaylist> & { name: string }): MockPlaylist {
    const id = p.id ?? spotifyId(`pl-${++this.counter}`);
    const pl: MockPlaylist = {
      id,
      description: null,
      snapshot_id: `snap-${this.counter}`,
      public: false,
      owner: { id: this.me.id },
      external_urls: { spotify: `https://open.spotify.com/playlist/${id}` },
      items: [],
      ...p,
    } as MockPlaylist;
    this.playlists.set(id, pl);
    return pl;
  }

  find(method: string, path: RegExp): MockRequest[] {
    return this.requests.filter((r) => r.method === method && path.test(r.path));
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const text = await req.text();
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = Object.fromEntries(new URLSearchParams(text));
      }
    }
    const r: MockRequest = {
      method: req.method,
      path: url.pathname,
      search: url.searchParams,
      body,
      auth: req.headers.get("authorization"),
    };
    this.requests.push(r);

    const f = this.failures.find((x) => x.method === req.method && x.path.test(url.pathname) && x.times > 0);
    if (f) {
      f.times--;
      return Response.json({ error: { status: f.status, message: "Injected failure" } }, {
        status: f.status,
        headers: f.headers,
      });
    }

    if (url.pathname === "/api/token") return this.token(req, body);

    if (!url.pathname.startsWith("/v1/")) return new Response("not found", { status: 404 });
    const bearer = r.auth?.replace(/^Bearer /, "") ?? "";
    if (!this.accessTokens.has(bearer)) {
      return Response.json({ error: { status: 401, message: "The access token expired" } }, { status: 401 });
    }
    const p = url.pathname.slice(3);

    if (req.method === "GET" && p === "/me") return Response.json({ ...this.me, type: "user" });
    if (req.method === "GET" && p === "/me/player/recently-played") return this.recentlyPlayed(url);
    if (req.method === "GET" && p === "/me/playlists") {
      const items = [...this.playlists.values()].map(({ items: _i, ...pl }) => pl);
      return Response.json({ items, next: null, total: items.length, limit: 50, offset: 0 });
    }
    if (req.method === "POST" && p === "/me/playlists") {
      const pl = this.addPlaylist({ name: body.name, description: body.description ?? null, public: body.public });
      const { items: _i, ...out } = pl;
      return Response.json(out, { status: 201 });
    }
    const m = p.match(/^\/playlists\/([^/]+)\/items$/);
    if (m) {
      const pl = this.playlists.get(m[1]);
      if (!pl) return Response.json({ error: { status: 404, message: "Not found." } }, { status: 404 });
      const uris: string[] = body?.uris ?? [];
      if (uris.some((u) => !/^spotify:track:[A-Za-z0-9]{22}$/.test(u) || u.includes("UNAVAILABLE"))) {
        return Response.json({ error: { status: 400, message: "Invalid track uri" } }, { status: 400 });
      }
      if (req.method === "POST") pl.items.push(...uris);
      else if (req.method === "PUT") pl.items = [...uris];
      else return new Response("", { status: 405 });
      pl.snapshot_id = `snap-${++this.counter}`;
      return Response.json({ snapshot_id: pl.snapshot_id }, { status: req.method === "POST" ? 201 : 200 });
    }
    return Response.json({ error: { status: 404, message: "Service not found" } }, { status: 404 });
  }

  private token(req: Request, body: Record<string, string>): Response {
    if (!req.headers.get("authorization")?.startsWith("Basic ")) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    if (body.grant_type === "authorization_code") {
      if (!this.validCodes.has(body.code)) {
        return Response.json({ error: "invalid_grant", error_description: "Invalid authorization code" }, {
          status: 400,
        });
      }
      this.validCodes.delete(body.code);
      return Response.json({
        access_token: this.issueAccessToken(),
        token_type: "Bearer",
        scope: this.grantedScope,
        expires_in: 3600,
        refresh_token: `mock-refresh-${crypto.randomUUID()}`,
      });
    }
    if (body.grant_type === "refresh_token") {
      if (!this.refreshTokenValid) {
        return Response.json({ error: "invalid_grant", error_description: "Invalid refresh token" }, {
          status: 400,
        });
      }
      return Response.json({
        access_token: this.issueAccessToken(),
        token_type: "Bearer",
        scope: this.grantedScope,
        expires_in: 3600,
        ...(this.rotateRefreshToken ? { refresh_token: `mock-refresh-${crypto.randomUUID()}` } : {}),
      });
    }
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  /** Oldest-first window after the cursor, returned newest-first, with `next` if more remain. */
  private recentlyPlayed(url: URL): Response {
    const after = url.searchParams.get("after");
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), this.pageLimit);
    const all = [...this.history].sort((a, b) => Date.parse(a.played_at) - Date.parse(b.played_at));
    const sorted = Number.isFinite(this.retain) ? all.slice(-this.retain) : all;
    const eligible = after ? sorted.filter((i) => Date.parse(i.played_at) > Number(after)) : sorted.slice(-limit);
    const page = eligible.slice(0, limit);
    const more = eligible.length > page.length;
    const newest = page.length ? Date.parse(page[page.length - 1].played_at) : null;
    return Response.json({
      href: url.toString(),
      limit,
      items: [...page].reverse(),
      next: more && newest !== null
        ? `${this.baseUrl}/v1/me/player/recently-played?after=${newest}&limit=${limit}`
        : null,
      cursors: page.length ? { after: String(newest), before: String(Date.parse(page[0].played_at)) } : null,
    });
  }
}
