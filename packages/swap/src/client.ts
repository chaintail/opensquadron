/**
 * Keyless Jupiter Swap v1 HTTP client (`lite-api.jup.ag`).
 *
 * Browser-safe: uses `globalThis.fetch`, enforces keyless host-only access, minimum spacing
 * between requests, a hard per-client request cap, and HTTP 429 exponential backoff.
 */
import type { Address, U64 } from "@opensquadron/contracts";
import {
  DEFAULT_MAX_ACCOUNTS,
  DEFAULT_QUOTE_PATH,
  DEFAULT_SWAP_INSTRUCTIONS_PATH,
  KEYLESS_JUPITER_HOST,
  SwapRefusalError,
} from "./types.ts";
import type {
  JupiterQuoteResponse,
  JupiterSwapInstructionsResponse,
  SwapGatePolicy,
} from "./types.ts";

export interface QuoteQueryParams {
  readonly inputMint: Address;
  readonly outputMint: Address;
  readonly amount: U64;
  readonly slippageBps: number;
  readonly onlyDirectRoutes?: boolean;
  readonly maxAccounts?: number;
  readonly dexes?: readonly string[];
  readonly excludeDexes?: readonly string[];
}

export interface SwapInstructionsQueryParams {
  readonly quoteResponse: JupiterQuoteResponse;
  readonly userPublicKey: Address;
  readonly wrapAndUnwrapSol: boolean;
}

export interface JupiterSwapClient {
  quote(params: QuoteQueryParams): Promise<JupiterQuoteResponse>;
  swapInstructions(params: SwapInstructionsQueryParams): Promise<JupiterSwapInstructionsResponse>;
  requestCount(): number;
}

export interface JupiterClientOptions {
  /** Optional parsed G-S1 gate policy; supplies the verified keyless host and paths. */
  readonly policy?: Pick<SwapGatePolicy, "host" | "baseUrl" | "quotePath" | "swapInstructionsPath">;
  /** Injectable fetch for offline tests. */
  readonly fetch?: typeof globalThis.fetch;
  /** Minimum milliseconds between consecutive HTTP calls. Default 1000 ms for live calls. */
  readonly minIntervalMs?: number;
  /** Maximum total HTTP calls (including retries). Default 80. */
  readonly maxRequests?: number;
  /** Maximum attempts per logical request on 429 / 5xx. Default 4. */
  readonly maxRetries?: number;
  /** Timeout per HTTP call in milliseconds. Default 20_000. */
  readonly timeoutMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
  /** Injectable sleep for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function apiError(message: string, extra?: { status?: number; endpoint?: string }): never {
  throw new SwapRefusalError({
    code: "API_ERROR",
    message,
    ...(extra?.status !== undefined ? { status: extra.status } : {}),
    ...(extra?.endpoint ? { endpoint: extra.endpoint } : {}),
  });
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const epoch = Date.parse(trimmed);
  if (!Number.isNaN(epoch)) return Math.max(0, epoch - Date.now());
  return null;
}

/**
 * Creates a keyless Jupiter Swap v1 client locked to `lite-api.jup.ag` with spacing,
 * request budget enforcement, and 429 backoff. Sends no API key header.
 */
export function createJupiterClient(options: JupiterClientOptions = {}): JupiterSwapClient {
  const host = options.policy?.host ?? KEYLESS_JUPITER_HOST;
  if (host !== KEYLESS_JUPITER_HOST) {
    apiError(`Only keyless Jupiter host ${KEYLESS_JUPITER_HOST} is allowed, got ${host}`);
  }
  const baseUrl = `https://${host}`;
  const quotePath = options.policy?.quotePath ?? DEFAULT_QUOTE_PATH;
  const swapInstructionsPath = options.policy?.swapInstructionsPath ?? DEFAULT_SWAP_INSTRUCTIONS_PATH;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const nowFn = options.now ?? Date.now;
  const sleepFn = options.sleep ?? defaultSleep;
  const minIntervalMs = options.minIntervalMs ?? 1_000;
  const maxRequests = options.maxRequests ?? 80;
  const maxRetries = options.maxRetries ?? 4;
  const timeoutMs = options.timeoutMs ?? 20_000;

  if (!Number.isInteger(minIntervalMs) || minIntervalMs < 0) {
    throw new Error("Invalid minIntervalMs");
  }
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new Error("Invalid maxRequests");
  }

  let totalRequests = 0;
  let lastRequestAt: number | null = null;
  let queue: Promise<void> = Promise.resolve();

  async function pace(): Promise<void> {
    const release = queue;
    let done!: () => void;
    queue = new Promise<void>((resolve) => {
      done = resolve;
    });
    await release;
    try {
      if (totalRequests >= maxRequests) {
        apiError(`Jupiter request budget exhausted (${maxRequests} requests)`);
      }
      if (lastRequestAt !== null && minIntervalMs > 0) {
        const waitMs = lastRequestAt + minIntervalMs - nowFn();
        if (waitMs > 0) await sleepFn(waitMs);
      }
      lastRequestAt = nowFn();
      totalRequests++;
    } finally {
      done();
    }
  }

  async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      await pace();
      try {
        const res = await fetchFn(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 429 || res.status === 408 || res.status >= 500) {
          const retryMs = parseRetryAfterMs(res.headers.get("retry-after"));
          const backoffMs = retryMs ?? Math.max(minIntervalMs, 1_000 * 2 ** attempt);
          lastError = new SwapRefusalError({
            code: "API_ERROR",
            message: `Jupiter HTTP ${res.status} on ${new URL(url).pathname}`,
            status: res.status,
            endpoint: baseUrl,
          });
          if (attempt + 1 < maxRetries) {
            await sleepFn(backoffMs);
            continue;
          }
          throw lastError;
        }
        const text = await res.text();
        if (!res.ok) {
          const noRoute =
            res.status === 400 &&
            /no\s+route|could\s+not\s+find\s+any\s+route|route\s+not\s+found|NO_ROUTES_FOUND/i.test(text);
          if (noRoute) {
            throw new SwapRefusalError({
              code: "ROUTE_UNAVAILABLE",
              message: `Jupiter found no route for the requested swap (${text.slice(0, 180)})`,
            });
          }
          apiError(`Jupiter HTTP ${res.status}: ${text.slice(0, 180)}`, {
            status: res.status,
            endpoint: baseUrl,
          });
        }
        try {
          return JSON.parse(text) as T;
        } catch {
          apiError("Jupiter returned invalid JSON response", { status: res.status, endpoint: baseUrl });
        }
      } catch (error) {
        if (error instanceof SwapRefusalError) {
          if (error.code === "ROUTE_UNAVAILABLE") throw error;
          if (error.code === "API_ERROR" && error.refusal.code === "API_ERROR" && error.refusal.status !== undefined) {
            const st = error.refusal.status;
            if (st !== 429 && st !== 408 && st < 500) throw error;
          }
          if (error.message.includes("budget exhausted")) throw error;
        }
        lastError = error;
        if (attempt + 1 < maxRetries) {
          await sleepFn(Math.max(minIntervalMs, 1_000 * 2 ** attempt));
          continue;
        }
      }
    }
    if (lastError instanceof SwapRefusalError) throw lastError;
    apiError(
      `Jupiter request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      { endpoint: baseUrl },
    );
  }

  return {
    async quote(params: QuoteQueryParams): Promise<JupiterQuoteResponse> {
      const search = new URLSearchParams({
        inputMint: params.inputMint,
        outputMint: params.outputMint,
        amount: params.amount,
        slippageBps: String(params.slippageBps),
        swapMode: "ExactIn",
        maxAccounts: String(params.maxAccounts ?? DEFAULT_MAX_ACCOUNTS),
      });
      if (params.onlyDirectRoutes) search.set("onlyDirectRoutes", "true");
      if (params.dexes && params.dexes.length > 0) search.set("dexes", params.dexes.join(","));
      if (params.excludeDexes && params.excludeDexes.length > 0) {
        search.set("excludeDexes", params.excludeDexes.join(","));
      }
      const url = `${baseUrl}${quotePath}?${search.toString()}`;
      return requestJson<JupiterQuoteResponse>(url, { method: "GET" });
    },

    async swapInstructions(params: SwapInstructionsQueryParams): Promise<JupiterSwapInstructionsResponse> {
      const url = `${baseUrl}${swapInstructionsPath}`;
      return requestJson<JupiterSwapInstructionsResponse>(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          quoteResponse: params.quoteResponse,
          userPublicKey: params.userPublicKey,
          wrapAndUnwrapSol: params.wrapAndUnwrapSol,
          prioritizationFeeLamports: 0,
        }),
      });
    },

    requestCount(): number {
      return totalRequests;
    },
  };
}
