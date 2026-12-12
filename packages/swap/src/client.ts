/** Anonymous, browser-safe, exact-in Jupiter V2 builds. G-S1 is DEX evidence, never an endpoint override. */
import type { Address, U64 } from "@opensquadron/contracts";
import { isValidAddress, parseU64 } from "./bytes.ts";
import { parseJupiterBuild } from "./buildResponse.ts";
import {
  DEFAULT_MAX_ACCOUNTS, DEFAULT_MAX_SLIPPAGE_BPS, DEFAULT_QUOTE_PATH, DEFAULT_SWAP_INSTRUCTIONS_PATH,
  GATE_JUPITER_HOST, JUPITER_BUILD_URL, SwapRefusalError,
} from "./types.ts";
import type { JupiterQuoteResponse, JupiterSwapInstructionsResponse, SwapGatePolicy } from "./types.ts";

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

export interface JupiterBuildQuery extends QuoteQueryParams {
  readonly taker: Address;
  readonly wrapAndUnwrapSol: boolean;
}

export interface JupiterBuild {
  readonly quote: JupiterQuoteResponse;
  readonly swapInstructions: JupiterSwapInstructionsResponse;
}

export interface JupiterSwapClient {
  build(params: JupiterBuildQuery): Promise<JupiterBuild>;
  requestCount(): number;
}

export interface JupiterClientOptions {
  readonly policy?: Pick<SwapGatePolicy, "host" | "baseUrl" | "quotePath" | "swapInstructionsPath">;
  readonly fetch?: typeof globalThis.fetch;
  readonly minIntervalMs?: number;
  readonly maxRequests?: number;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const KEYLESS_INTERVAL = 2_000;
const MAX_RESPONSE = 512 * 1024;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function apiError(message: string, status?: number): never {
  throw new SwapRefusalError({
    code: "API_ERROR", message, endpoint: JUPITER_BUILD_URL, ...(status !== undefined ? { status } : {}),
  });
}

function retryDelay(value: string | null, now: number, attempt: number): number {
  const wait = !value ? NaN : /^\d+$/.test(value) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Math.max(KEYLESS_INTERVAL, Number.isFinite(wait) ? wait : KEYLESS_INTERVAL * 2 ** attempt);
}

/** Serialize starts across fresh clients as well as concurrent refresh and wallet checks. */
function scheduler() {
  let queue = Promise.resolve();
  let next = 0;
  return {
    async reserve(now: () => number, pause: (ms: number) => Promise<void>, interval: number, signal?: AbortSignal) {
      const previous = queue;
      let done!: () => void;
      queue = new Promise<void>(resolve => { done = resolve; });
      await previous;
      try {
        signal?.throwIfAborted();
        // A concurrent response may extend the backoff while this call waits.
        while (next > now()) {
          await pause(next - now());
          signal?.throwIfAborted();
        }
        next = now() + interval;
      } finally { done(); }
    },
    backoff(until: number) { next = Math.max(next, until); },
  };
}

const shared = scheduler();

function buildUrl(params: JupiterBuildQuery): string {
  const max = params.maxAccounts ?? DEFAULT_MAX_ACCOUNTS;
  if (!isValidAddress(params.inputMint) || !isValidAddress(params.outputMint) || !isValidAddress(params.taker) ||
      params.inputMint === params.outputMint || typeof params.wrapAndUnwrapSol !== "boolean" ||
      !Number.isInteger(max) || max < 1 || max > 64 ||
      !Number.isInteger(params.slippageBps) || params.slippageBps < 0 || params.slippageBps > DEFAULT_MAX_SLIPPAGE_BPS) {
    apiError("Invalid Jupiter build parameters.");
  }
  try {
    if (typeof params.amount !== "string" || params.amount.length > 20 || parseU64(params.amount, "amount") === 0n) {
      apiError("Invalid amount.");
    }
  } catch { apiError("Invalid amount."); }
  const search = new URLSearchParams({
    inputMint: params.inputMint, outputMint: params.outputMint, amount: params.amount, taker: params.taker,
    slippageBps: String(params.slippageBps), wrapAndUnwrapSol: String(params.wrapAndUnwrapSol),
    maxAccounts: String(max), transactionVersion: "0",
  });
  if (params.onlyDirectRoutes) search.set("onlyDirectRoutes", "true");
  if (params.dexes?.length) search.set("dexes", params.dexes.join(","));
  if (params.excludeDexes?.length) search.set("excludeDexes", params.excludeDexes.join(","));
  return JUPITER_BUILD_URL + "?" + search;
}

async function readBounded(response: Response): Promise<string> {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_RESPONSE) apiError("Invalid response size.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return body + decoder.decode();
      bytes += next.value.byteLength;
      if (bytes > MAX_RESPONSE) apiError("Jupiter response too large.");
      body += decoder.decode(next.value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

export function createJupiterClient(options: JupiterClientOptions = {}): JupiterSwapClient {
  const policy = options.policy;
  if (policy && (policy.host !== GATE_JUPITER_HOST || policy.baseUrl !== "https://" + GATE_JUPITER_HOST ||
      policy.quotePath !== DEFAULT_QUOTE_PATH || policy.swapInstructionsPath !== DEFAULT_SWAP_INSTRUCTIONS_PATH)) {
    apiError("Unexpected G-S1 endpoint evidence.");
  }
  const timedFixture = options.now !== undefined && options.sleep !== undefined && options.fetch !== undefined;
  const pacing = timedFixture ? scheduler() : shared;
  const now = timedFixture ? options.now! : Date.now;
  const pause = timedFixture ? options.sleep! : sleep;
  const interval = Math.max(timedFixture ? 0 : KEYLESS_INTERVAL, options.minIntervalMs ?? KEYLESS_INTERVAL);
  const budget = options.maxRequests ?? 80;
  const attempts = options.maxRetries ?? 3;
  const timeout = options.timeoutMs ?? 12_000;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const signal = options.signal;
  if (![budget, attempts, timeout, interval].every(Number.isSafeInteger) || budget < 1 || attempts < 1 ||
      timeout < 1 || timeout > 60_000 || interval > 60_000) apiError("Invalid request limits.");
  let count = 0;
  return {
    requestCount: () => count,
    async build(params) {
      const request = { ...params };
      const url = buildUrl(request);
      for (let i = 0; i < attempts; i++) {
        if (count >= budget) apiError("Jupiter request budget exhausted.");
        await pacing.reserve(now, pause, interval, signal);
        if (count >= budget) apiError("Jupiter request budget exhausted.");
        count++;
        let response: Response;
        try {
          const timeoutSignal = AbortSignal.timeout(timeout);
          response = await fetchFn(url, {
            method: "GET", cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
            signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
          });
        } catch {
          signal?.throwIfAborted();
          if (i + 1 < attempts) continue;
          apiError("Could not reach Jupiter.");
        }
        signal?.throwIfAborted();
        if (response.redirected || (response.url && response.url !== url)) apiError("Unexpected response origin.");
        if (response.status === 429 || response.status === 408 || response.status >= 500) {
          const delay = retryDelay(response.headers.get("retry-after"), now(), i);
          pacing.backoff(now() + Math.min(delay, 60_000));
          await response.body?.cancel().catch(() => undefined);
          if (i + 1 < attempts && delay <= 15_000) continue;
          apiError("Jupiter request was rate limited or unavailable.", response.status);
        }
        const body = await readBounded(response);
        signal?.throwIfAborted();
        if (!response.ok) {
          if (response.status === 400 && /no\s+route|could\s+not\s+find\s+any\s+route|route\s+not\s+found|NO_ROUTES_FOUND/i.test(body)) {
            throw new SwapRefusalError({ code: "ROUTE_UNAVAILABLE", message: "No route for this swap." });
          }
          apiError("Jupiter refused the build.", response.status);
        }
        let payload: unknown;
        try { payload = JSON.parse(body); } catch { apiError("Jupiter returned invalid JSON."); }
        return parseJupiterBuild(payload, request);
      }
      apiError("Jupiter did not respond.");
    },
  };
}
