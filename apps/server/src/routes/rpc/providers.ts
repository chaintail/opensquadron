import type { JsonRpcResponse } from "@opensquadron/contracts";

export interface Provider {
  /** Short public name used in logs and test assertions. Never contains a key. */
  name: string;
  /** Full endpoint URL, key included. Never logged, never returned to a client. */
  url: string;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function endpoint(name: string, value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  let url: URL;
  try { url = new URL(text); } catch { throw new Error(`Invalid RPC proxy configuration: ${name}`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error(`Invalid RPC proxy configuration: ${name}`);
  }
  return url.href;
}

/**
 * Providers in failover order: Helius, OrbitFlare, then the server's own `RPC_URL` when it is
 * a different endpoint. Error text names the setting only; values can hold credentials.
 */
export function providersFromEnv(env: NodeJS.ProcessEnv, fallbackUrl: string): Provider[] {
  const list: Provider[] = [];
  const add = (name: string, url: string | undefined) => {
    if (url && !list.some((p) => p.url === url)) list.push({ name, url });
  };
  add("helius", endpoint("HELIUS_RPC_URL", env.HELIUS_RPC_URL));
  add("orbitflare", endpoint("ORBITFLARE_RPC_URL", env.ORBITFLARE_RPC_URL));
  add("public", endpoint("RPC_URL", fallbackUrl));
  return list;
}

export class ProviderFailure extends Error {
  /** Set when the provider answered HTTP 429: how long to leave it alone before asking again. */
  readonly busyMs: number | undefined;
  constructor(message: string, busyMs?: number) { super(message); this.busyMs = busyMs; }
}

/** `Retry-After` in seconds, capped at 5 s; 1 s when absent or not a number of seconds. */
const busyMs = (header: string | null): number => {
  const seconds = header === null || header.trim() === "" ? Number.NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 5) * 1000 : 1000;
};

/** JSON-RPC codes a node uses to say it cannot serve right now; another provider may. */
const UNHEALTHY_CODES = new Set([-32005, -32014, -32015]);

export const isUnhealthy = (r: JsonRpcResponse): boolean => !!r.error && UNHEALTHY_CODES.has(r.error.code);

const MAX_RESPONSE_BYTES = 16_000_000;

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("too large");
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("too large");
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/** One upstream POST. Throws ProviderFailure for anything that should move to the next provider. */
export async function callProvider(
  provider: Provider, payload: unknown, fetcher: typeof fetch, timeoutMs: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(provider.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw new ProviderFailure(`${provider.name} unreachable`); }
  if (response.status === 429) throw new ProviderFailure(`${provider.name} answered 429`, busyMs(response.headers.get("retry-after")));
  if (!response.ok) throw new ProviderFailure(`${provider.name} answered ${response.status}`);
  let text: string;
  try { text = await readBoundedText(response, MAX_RESPONSE_BYTES); }
  catch (err) {
    throw new ProviderFailure(err instanceof Error && err.message === "too large"
      ? `${provider.name} response too large` : `${provider.name} read failed`);
  }
  try { return JSON.parse(text); } catch { throw new ProviderFailure(`${provider.name} sent invalid JSON`); }
}
