import { assert, assertEquals } from "jsr:@std/assert@1";
import { identifyCaller } from "../../supabase/functions/_shared/auth.ts";
import { AppError, redactString, safeErrorMessage } from "../../supabase/functions/_shared/errors.ts";
import { redact } from "../../supabase/functions/_shared/logger.ts";
import { errorBody, errorResponse, fail, ok, successBody } from "../../supabase/functions/_shared/responses.ts";
import { withEnv } from "./helpers.ts";

Deno.test("success response format", async () => {
  assertEquals(successBody({ a: 1 }), { success: true, data: { a: 1 }, error: null });
  const res = ok({ a: 1 }, 201);
  assertEquals(res.status, 201);
  assertEquals(res.headers.get("content-type"), "application/json; charset=utf-8");
  assertEquals(res.headers.get("cache-control"), "no-store");
  assertEquals(await res.json(), { success: true, data: { a: 1 }, error: null });
});

Deno.test("error response format", async () => {
  assertEquals(errorBody("SPOTIFY_AUTH_FAILED", "Spotify authentication failed."), {
    success: false,
    data: null,
    error: { code: "SPOTIFY_AUTH_FAILED", message: "Spotify authentication failed." },
  });
  const res = fail("X", "y", 418, "req-1");
  assertEquals(res.status, 418);
  assertEquals((await res.json()).error, { code: "X", message: "y", request_id: "req-1" });
});

Deno.test("errorResponse: AppError keeps code/status; unknown errors are masked", async () => {
  const r1 = errorResponse(new AppError("NOT_FOUND", "User not found.", 404));
  assertEquals(r1.status, 404);
  assertEquals((await r1.json()).error.code, "NOT_FOUND");

  const r2 = errorResponse(new Error("password=hunter2 connection to 10.0.0.1 failed"));
  assertEquals(r2.status, 500);
  const body = await r2.json();
  assertEquals(body.error.code, "INTERNAL_ERROR");
  assert(!JSON.stringify(body).includes("hunter2"));

  const r3 = errorResponse(new AppError("RATE_LIMITED", "slow down", 429, { retry_after: 30 }));
  assertEquals(r3.headers.get("retry-after"), "30");
});

Deno.test("logger redacts sensitive keys and secret-looking strings", () => {
  const out = redact({
    access_token: "BQabc",
    nested: { refresh_token: "AQxyz", clientSecret: "s", ok: "fine", Authorization: "Bearer abc" },
    msg: "failed with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig and sb_secret_abc123",
    url: "https://x/cb?code=abc123&state=zzz",
  }) as Record<string, any>;
  assertEquals(out.access_token, "[REDACTED]");
  assertEquals(out.nested.refresh_token, "[REDACTED]");
  assertEquals(out.nested.clientSecret, "[REDACTED]");
  assertEquals(out.nested.Authorization, "[REDACTED]");
  assertEquals(out.nested.ok, "fine");
  assert(!out.msg.includes("eyJ"));
  assert(!out.msg.includes("sb_secret_abc123"));
  assert(!out.url.includes("abc123"));
  assert(!redactString("refresh_token=AQxyz&x=1").includes("AQxyz"));
  assert(!safeErrorMessage(new Error("Basic Y2xpZW50OnNlY3JldA==")).includes("Y2xpZW50"));
});

const KEY = "k".repeat(40);
const CRON = "c".repeat(40);
const req = (headers: Record<string, string>) => new Request("http://x/fn", { headers });

Deno.test("identifyCaller: admin / cron / public separation", async () => {
  await withEnv({ APP_API_KEY: KEY, CRON_SECRET: CRON }, () => {
    assertEquals(identifyCaller(req({ "x-api-key": KEY }), "admin"), "admin");
    assertEquals(identifyCaller(req({ "x-api-key": "wrong" }), "admin"), null);
    assertEquals(identifyCaller(req({}), "admin"), null);
    // cron secret is not an admin key
    assertEquals(identifyCaller(req({ "x-api-key": CRON }), "admin"), null);
    assertEquals(identifyCaller(req({ "x-cron-secret": CRON }), "admin"), null);
    // admin key is not accepted on cron-only endpoints
    assertEquals(identifyCaller(req({ "x-api-key": KEY }), "cron"), null);
    assertEquals(identifyCaller(req({ "x-cron-secret": CRON }), "cron"), "cron");
    assertEquals(identifyCaller(req({ "x-cron-secret": CRON }), "admin_or_cron"), "cron");
    assertEquals(identifyCaller(req({ "x-api-key": KEY }), "admin_or_cron"), "admin");
    assertEquals(identifyCaller(req({}), "public"), "public");
  });
});

Deno.test("identifyCaller: fails closed when secrets are missing or weak", async () => {
  await withEnv({ APP_API_KEY: undefined, CRON_SECRET: "short" }, () => {
    for (const [h, mode] of [["x-api-key", "admin"], ["x-cron-secret", "cron"]] as const) {
      try {
        identifyCaller(req({ [h]: "anything" }), mode);
        throw new Error("expected config error");
      } catch (e) {
        assert(e instanceof AppError);
        assertEquals(e.code, "CONFIG_ERROR");
      }
    }
  });
});
