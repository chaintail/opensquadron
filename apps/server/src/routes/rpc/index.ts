import { Router } from "express";
import type { Request } from "express";
import type { ApiError } from "@opensquadron/contracts";
import type { CoreServices } from "../../core/index.ts";
import { HttpError } from "../../core/index.ts";
import { isAllowedMethod, isSendMethod } from "./allowlist.ts";
import { providersFromEnv } from "./providers.ts";
import type { Provider } from "./providers.ts";
import { AllProvidersFailed, MAX_BATCH, RpcProxy } from "./proxy.ts";

export { READ_METHODS, SEND_METHODS, isAllowedMethod } from "./allowlist.ts";
export { providersFromEnv } from "./providers.ts";
export type { Provider } from "./providers.ts";
export { RpcProxy } from "./proxy.ts";

export interface RpcRouterOptions {
  providers?: Provider[];
  fetcher?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

const integer = (env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number => {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid RPC proxy configuration: ${name}`);
  return value;
};

/**
 * `POST /v1/rpc`: JSON-RPC pass-through with a method allow-list, a per-peer rate limit and
 * provider failover. Read path only: a signing-path read is always cross-checked against a
 * second endpoint by the device, so nothing here is trusted for what a signature authorises.
 */
export function createRpcRouter(core: CoreServices, options: RpcRouterOptions = {}): Router {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const providers = options.providers ?? providersFromEnv(env, core.config.rpcUrl);
  const proxy = new RpcProxy({
    providers, fetcher: options.fetcher ?? ((input, init) => globalThis.fetch(input, init)), now,
    timeoutMs: integer(env, "RPC_PROXY_TIMEOUT_MS", 15_000, 60_000),
    cooldownMs: 30_000,
  });
  const readMax = integer(env, "RPC_PROXY_RATE_MAX", 240, 100_000);
  const sendMax = integer(env, "RPC_PROXY_SEND_RATE_MAX", 20, 10_000);
  const windowMs = core.config.rateLimitWindowMs;

  const charge = (req: Request, items: unknown[]) => {
    const peer = req.socket.remoteAddress ?? "local";
    const time = now();
    for (const item of items) {
      const method = (item as { method?: unknown } | null)?.method;
      const send = typeof method === "string" && isAllowedMethod(method) && isSendMethod(method);
      // Refused and malformed items cost nothing upstream, but still count against the read limit.
      const result = core.store.rateLimit(`rpc:${send ? "send" : "read"}:${peer}`, send ? sendMax : readMax, windowMs, time);
      if (!result.allowed) {
        throw Object.assign(new HttpError(429, "RATE_LIMITED", "Too many RPC requests. Try again shortly."),
          { retryAfterSeconds: Math.max(1, Math.ceil((result.resetAt - time) / 1000)) });
      }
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
      res.json(await proxy.handle(body));
    } catch (error) {
      const retry = (error as { retryAfterSeconds?: number }).retryAfterSeconds;
      if (retry) res.setHeader("Retry-After", String(retry));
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
