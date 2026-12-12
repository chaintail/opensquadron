import { Router } from "express";
import type { Request } from "express";
import { JsonRpcRequestSchema } from "@opensquadron/contracts";
import type { ApiError } from "@opensquadron/contracts";
import type { CoreServices } from "../../core/index.ts";
import { HttpError } from "../../core/index.ts";
import { clientAddress } from "../../core/client-ip.ts";
import { isAllowedMethod, isSendMethod } from "./allowlist.ts";
import {
  DEFAULT_TX_RESEND_MAX,
  extractSignedTransactionSignature,
  RESEND_WINDOW_MS,
  SendResendTracker,
} from "./limiter.ts";
import { providersFromEnv } from "./providers.ts";
import type { Provider } from "./providers.ts";
import { AllProvidersFailed, MAX_BATCH, ProvidersBusy, RpcProxy } from "./proxy.ts";

export { READ_METHODS, SEND_METHODS, isAllowedMethod } from "./allowlist.ts";
export { DEFAULT_TX_RESEND_MAX, extractSignedTransactionSignature, RESEND_WINDOW_MS, SendResendTracker } from "./limiter.ts";
export { providersFromEnv } from "./providers.ts";
export type { Provider } from "./providers.ts";
export { RpcProxy } from "./proxy.ts";

export interface RpcRouterOptions {
  providers?: Provider[];
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
}

const integer = (env: NodeJS.ProcessEnv, name: string, fallback: number, max: number, min = 1): number => {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid RPC proxy configuration: ${name}`);
  return value;
};

/**
 * Default ceiling on items forwarded for every client together, per core rate window (60 s).
 * Measured: one web visitor on the production build (testkit squadron, in-app navigation through
 * overview, assets, proposals, sign, members, health, positions, risk) sent at most 154 items to
 * the primary endpoint in any 60 s, so 1600 keeps one normal visitor under 10% of the ceiling.
 */
export const DEFAULT_GLOBAL_RATE_MAX = 1_600;

/**
 * `POST /v1/rpc`: JSON-RPC pass-through with a method allow-list, a per-client rate limit, a
 * ceiling across all clients and provider failover. The client is the Cloudflare
 * `CF-Connecting-IP` when the direct peer is `TRUSTED_PROXY_PEER`, else the direct peer, so
 * visitors behind the tunnel do not share one budget. Read path only: a signing-path read is always cross-checked against a
 * second endpoint by the device, so nothing here is trusted for what a signature authorises.
 */
export function createRpcRouter(core: CoreServices, options: RpcRouterOptions = {}): Router {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const providers = options.providers ?? providersFromEnv(env, core.config.rpcUrl);
  const proxy = new RpcProxy({
    providers, fetcher: options.fetcher ?? ((input, init) => globalThis.fetch(input, init)), now,
    timeoutMs: integer(env, "RPC_PROXY_TIMEOUT_MS", 15_000, 60_000),
    sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    cooldownMs: 30_000,
    // The web client gives up after 10 s, so a request never queues longer than 9 s.
    queueMaxMs: integer(env, "RPC_PROXY_QUEUE_MAX_MS", 6_000, 9_000),
    drainRps: integer(env, "RPC_PROXY_DRAIN_RPS", 10, 1_000),
    cacheMs: integer(env, "RPC_PROXY_CACHE_MS", 2_000, 60_000, 0),
  });
  const readMax = integer(env, "RPC_PROXY_RATE_MAX", 240, 100_000);
  const sendMax = integer(env, "RPC_PROXY_SEND_RATE_MAX", 20, 10_000);
  const txResendMax = integer(env, "RPC_PROXY_TX_RESEND_MAX", DEFAULT_TX_RESEND_MAX, 1_000);
  const globalMax = integer(env, "RPC_PROXY_GLOBAL_RATE_MAX", DEFAULT_GLOBAL_RATE_MAX, 1_000_000);
  const windowMs = core.config.rateLimitWindowMs;
  const resendTracker = new SendResendTracker({ windowMs: RESEND_WINDOW_MS, maxResends: txResendMax });

  const limited = (resetAt: number, time: number) =>
    Object.assign(new HttpError(429, "RATE_LIMITED", "Too many RPC requests. Try again shortly."),
      { retryAfterSeconds: Math.max(1, Math.ceil((resetAt - time) / 1000)) });

  /**
   * Reserves the whole request before anything is forwarded. Reads and refused or malformed items
   * spend the client's item budget (`rpc:read`); new sends and simulations spend its tighter send
   * budget; re-sends of a signed transaction are held only by the per-transaction re-send cap. Items that pass validation and will reach a provider
   * also spend the global ceiling. All counters are charged together in one store transaction, or
   * none of them is: a refused request costs nothing.
   */
  const charge = (req: Request, items: unknown[]) => {
    const peer = clientAddress(req, core.config.trustedProxyPeer);
    const time = now();
    const mutations: ({ kind: "added"; key: string } | { kind: "incremented"; key: string })[] = [];
    let readCost = 0, sendCost = 0, forwardCost = 0;
    try {
      for (const item of items) {
        const parsed = JsonRpcRequestSchema.safeParse(item);
        if (!parsed.success || !isAllowedMethod(parsed.data.method)) {
          // Refused and malformed items cost nothing upstream, but still count against the client.
          readCost += 1;
          continue;
        }
        forwardCost += 1;
        const method = parsed.data.method;
        if (!isSendMethod(method)) { readCost += 1; continue; }
        const sig = method === "sendTransaction" ? extractSignedTransactionSignature(item) : null;
        if (sig === null) { sendCost += 1; continue; }
        const seen = resendTracker.checkResend(peer, sig, time);
        if (seen.known) {
          if (!seen.allowed) throw limited(seen.resetAt, time);
          // A re-send is exempt from the client's budgets, as before (the tracker caps it per
          // transaction), but it still reaches a provider, so it spends the global ceiling.
          mutations.push({ kind: "incremented", key: resendTracker.keyFor(peer, sig) });
          continue;
        }
        resendTracker.recordFirstSend(peer, sig, time);
        mutations.push({ kind: "added", key: resendTracker.keyFor(peer, sig) });
        sendCost += 1;
      }
      // One ceiling for every client together caps upstream spend however many addresses a caller uses.
      const reserved = core.store.reserveRateLimits([
        { key: `rpc:read:${peer}`, max: readMax, cost: readCost },
        { key: `rpc:send:${peer}`, max: sendMax, cost: sendCost },
        { key: "rpc:global", max: globalMax, cost: forwardCost },
      ], windowMs, time);
      if (!reserved.allowed) throw limited(reserved.resetAt, time);
    } catch (error) {
      resendTracker.rollback(mutations);
      throw error;
    }
  };

  const router = Router();
  router.post("/rpc", async (req, res, next) => {
    try {
      const body: unknown = req.body;
      if (typeof body !== "object" || body === null) throw new HttpError(400, "INVALID_REQUEST", "Send a JSON-RPC request or a batch.");
      if (Array.isArray(body) && (body.length === 0 || body.length > MAX_BATCH)) {
        throw new HttpError(400, "INVALID_REQUEST", `A batch holds 1 to ${MAX_BATCH} requests.`);
      }
      charge(req, Array.isArray(body) ? body : [body]);
      // Only explicit display queries may share data. Older clients, native
      // wallets and every signing check take the fresh path by default.
      const purpose = req.get("X-OpenSquadron-Projection") === "1" ? "projection" : "fresh";
      res.set("Cache-Control", "no-store");
      res.json(await proxy.handle(body, purpose));
    } catch (error) {
      const retry = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) res.setHeader("Retry-After", String(retry));
      if (error instanceof ProvidersBusy) {
        res.status(429).json({ error: { code: "RATE_LIMITED", message: "The RPC provider is busy. Try again shortly." } } satisfies ApiError);
        return;
      }
      if (error instanceof AllProvidersFailed) {
        res.status(502).json({ error: { code: "RPC_UNAVAILABLE", message: "No RPC provider could answer. Try again shortly." } } satisfies ApiError);
        return;
      }
      next(error);
    }
  });
  return router;
}

export function createRouter(core: CoreServices): Router { return createRpcRouter(core); }
