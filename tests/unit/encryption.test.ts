import { assert, assertEquals, assertNotEquals, assertRejects, assertThrows } from "jsr:@std/assert@1";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  decrypt,
  encrypt,
  generateKey,
  importKey,
  sha256Hex,
  timingSafeEqual,
} from "../../supabase/functions/_shared/encryption.ts";
import { AppError } from "../../supabase/functions/_shared/errors.ts";

Deno.test("encryption: round-trips plaintext with AES-256-GCM", async () => {
  const key = await importKey(generateKey());
  const secret = "BQ-access-token-ü-✓-" + "x".repeat(300);
  const ct = await encrypt(secret, key, "spotify:u1:access");
  assert(ct.startsWith("v1."));
  assert(!ct.includes(secret));
  assertEquals(await decrypt(ct, key, "spotify:u1:access"), secret);
});

Deno.test("encryption: random IV gives different ciphertexts for same plaintext", async () => {
  const key = await importKey(generateKey());
  assertNotEquals(await encrypt("same", key), await encrypt("same", key));
});

Deno.test("encryption: AAD mismatch (ciphertext moved to another row/field) fails", async () => {
  const key = await importKey(generateKey());
  const ct = await encrypt("token", key, "spotify:user-a:access");
  await assertRejects(() => decrypt(ct, key, "spotify:user-b:access"), AppError, "could not be decrypted");
  await assertRejects(() => decrypt(ct, key, "spotify:user-a:refresh"), AppError);
});

Deno.test("encryption: tampered ciphertext fails authentication", async () => {
  const key = await importKey(generateKey());
  const ct = await encrypt("token", key);
  const [v, iv, body] = ct.split(".");
  const bytes = base64UrlToBytes(body);
  bytes[0] ^= 0x01;
  await assertRejects(() => decrypt(`${v}.${iv}.${bytesToBase64Url(bytes)}`, key), AppError);
});

Deno.test("encryption: wrong key fails", async () => {
  const ct = await encrypt("token", await importKey(generateKey()));
  const otherKey = await importKey(generateKey());
  await assertRejects(() => decrypt(ct, otherKey), AppError);
});

Deno.test("encryption: rejects malformed payloads and bad keys", async () => {
  const key = await importKey(generateKey());
  await assertRejects(() => decrypt("plain-text-token", key), AppError, "unsupported format");
  await assertRejects(() => decrypt("v2.aaa.bbb", key), AppError);
  await assertRejects(() => importKey(bytesToBase64Url(new Uint8Array(16))), AppError, "configured");
  // standard base64 (with + / =) is also accepted for 32-byte keys
  const std = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  await importKey(std);
});

Deno.test("timingSafeEqual and sha256Hex", async () => {
  assert(timingSafeEqual("abc", "abc"));
  assert(!timingSafeEqual("abc", "abd"));
  assert(!timingSafeEqual("abc", "abcd"));
  assert(!timingSafeEqual("", "a"));
  assertEquals(
    await sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

Deno.test("base64url helpers round-trip", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(37));
  const s = bytesToBase64Url(bytes);
  assert(!/[+/=]/.test(s));
  assertEquals(base64UrlToBytes(s), bytes);
  assertThrows(() => base64UrlToBytes("***"));
});
