/**
 * Print fresh random values for TOKEN_ENCRYPTION_KEY, APP_API_KEY and
 * CRON_SECRET. Output goes to stdout only; nothing is written to disk.
 *   deno task gen-secrets
 */
import { generateKey } from "../supabase/functions/_shared/encryption.ts";

const random = () => generateKey() + generateKey().slice(0, 11); // 54 chars, base64url

console.log(`TOKEN_ENCRYPTION_KEY=${generateKey()}`);
console.log(`APP_API_KEY=${random()}`);
console.log(`CRON_SECRET=${random()}`);
