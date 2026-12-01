export interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

export type Calls = RecordedCall[] & { restore: () => void };

/** Replace globalThis.fetch with a scripted responder; records every call. */
export function stubFetch(
  responder: (call: RecordedCall, index: number) => Response | Promise<Response>,
): Calls {
  const original = globalThis.fetch;
  const calls = [] as unknown as Calls;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body == null ? null : String(init.body);
    const call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body };
    calls.push(call);
    return await responder(call, calls.length - 1);
  }) as typeof fetch;
  calls.restore = () => {
    globalThis.fetch = original;
  };
  return calls;
}

/** Run `fn` with temporary env vars, restoring previous values afterwards. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = Deno.env.get(k);
    if (v === undefined) Deno.env.delete(k);
    else Deno.env.set(k, v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  }
}

Deno.env.set("LOG_SILENT", "true");
