import { fileURLToPath } from "node:url";
import express from "express";
import type { Request, RequestHandler } from "express";
import type { Address, HealthResponse } from "@opensquadron/contracts";
import { normalizeIpLiteral } from "./config.ts";
import type { ServerConfig } from "./config.ts";
import { Auth } from "./auth.ts";
import { errorHandler, HttpError, notFound } from "./errors.ts";
import { MembershipReader } from "./membership.ts";
import type { MemberReader } from "./membership.ts";
import { mountRoutes } from "./routes.ts";
import { Store } from "./store.ts";
import { configureNotifications } from "./notifications.ts";
import type { NotificationOptions } from "./notifications.ts";
import { configureMcp } from "./mcp.ts";
import type { McpHostOptions } from "./mcp.ts";
import { createServerAgentHost } from "./agent.ts";
import type { ServerAgentHostOptions } from "./agent.ts";
import type { AgentHost } from "../agent-host/runner/index.ts";

export interface CoreServices {
  config: ServerConfig;
  store: Store;
  auth: Auth;
  /** The single process-wide agent host built by `core/agent.ts` (shared by scheduler, watcher and routes). */
  agentHost?: AgentHost;
  /** Environment passed into app composition (used by routes such as agent rate-limit settings). */
  env?: NodeJS.ProcessEnv;
}

export interface AppOptions {
  routesDirectory?: string;
  now?: () => number;
  fetcher?: typeof fetch;
  readMember?: MemberReader;
  health?: () => HealthResponse | Promise<HealthResponse>;
  notifications?: NotificationOptions;
  mcp?: McpHostOptions;
  /** Single agent host options (`env` defaults to `process.env`). */
  agent?: ServerAgentHostOptions;
}

const BEARER_SESSION_RE = /^Bearer ([A-Za-z0-9_-]{43})$/i;
const AGENT_ROUTE_RE = /^\/v1\/squadrons\/([1-9A-HJ-NP-Za-km-z]{32,44})\/agent\/?$/;
/** Default per-session, per-squadron pure-pause limit per rate-limit window (AG-21). */
export const DEFAULT_AGENT_PAUSE_RATE_MAX = 15;
/** Default per-session pure-pause limit across all squadrons per rate-limit window (AG-21). */
export const DEFAULT_AGENT_PAUSE_SESSION_RATE_MAX = 30;
const MAX_AGENT_PAUSE_RATE_CEILING = 1_000;
const MAX_AGENT_PAUSE_SESSION_RATE_CEILING = 2_000;

function parseBoundedRateInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`Invalid agent rate configuration: ${name}`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSignInRequest(req: Request): boolean {
  return req.method === "POST" && (req.path === "/v1/session" || req.path === "/v1/session/");
}

function purePauseMultisig(req: Request): Address | null {
  if (req.method !== "PATCH") return null;
  const path = `${req.baseUrl}${req.path}`;
  const match = AGENT_ROUTE_RE.exec(path);
  if (!match) return null;
  if (!isPlainObject(req.body)) return null;
  const keys = Object.keys(req.body);
  if (keys.length !== 1 || keys[0] !== "paused") return null;
  if (req.body.paused !== true) return null;
  return match[1] as Address;
}

function peerAddress(req: Request): string {
  const raw = req.socket.remoteAddress ?? "local";
  return normalizeIpLiteral(raw) ?? raw;
}

export async function createApp(config: ServerConfig, options: AppOptions = {}) {
  const now = options.now ?? Date.now;
  const store = new Store(config.databasePath);
  let notifications: ReturnType<typeof configureNotifications> | undefined;
  let agentHost: AgentHost | undefined;
  let unsubscribeWatcher: (() => void) | undefined;
  try {
    const membership = new MembershipReader(config, options.fetcher, now);
    const readMember = options.readMember ?? membership.readMember;
    const auth = new Auth(config, store, readMember, now, {
      onMembershipDenied(req, address) {
        if (purePauseMultisig(req) !== null) {
          store.rateLimit(`pause:denied:${address}`, config.sessionRateLimitMax, config.rateLimitWindowMs, now());
        }
      },
    });
    const agentEnv = options.agent?.env ?? process.env;
    const core: CoreServices = { config, store, auth, env: agentEnv };
    notifications = configureNotifications(core, options.notifications, options.fetcher, now);
    const watcher = notifications;
    const watcherRuntime = watcher.runtime;

    agentHost = createServerAgentHost(core, {
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      ...(watcherRuntime
        ? {
            auditNotify: watcherRuntime.auditPublisher,
            publishNotification: (event) => watcherRuntime.publish(event),
            auditSquadrons: () => watcherRuntime.auditSquadrons(),
            hasAuditSubscriber: (multisig) => watcherRuntime.hasAuditSubscriber(multisig),
            ...(options.notifications?.rpc && !options.agent?.rpc && !options.agent?.auditRpc
              ? { auditRpc: options.notifications.rpc }
              : {}),
          }
        : {}),
      ...(options.now ? { now } : {}),
      ...options.agent,
      env: agentEnv,
    });
    core.agentHost = agentHost;
    if (watcherRuntime) {
      const boundHost = agentHost;
      unsubscribeWatcher = watcherRuntime.onEvent((event) => {
        boundHost.enqueueWatcherEvent(event);
      });
    }

    const mcp = configureMcp(
      core,
      readMember,
      {
        ...(options.mcp ?? {}),
        readAgent: options.mcp?.readAgent ?? ((multisig) => (agentHost!.isOffered(multisig) ? agentHost!.getAgent(multisig) : Promise.resolve(null))),
      },
      options.fetcher,
      now,
    );

    const app = express();
    app.disable("x-powered-by");
    // Proxies must not turn an untrusted X-Forwarded-For header into a rate-limit identity.
    app.set("trust proxy", false);
    app.locals.core = core;
    app.use((_req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      next();
    });

    // CORS and browser preflight stay ahead of the public limiter so preflights still succeed under flood.
    app.use((req, res, next) => {
      res.vary("Origin");
      if (req.get("origin") === config.siwsOrigin) {
        res.setHeader("Access-Control-Allow-Origin", config.siwsOrigin);
        if (req.method === "OPTIONS") {
          res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
          res.status(204).end(); return;
        }
      }
      next();
    });

    // Parse JSON for /v1 API routes before the public limiter so sign-in and pure agent-pause checks
    // can inspect req.body while preserving raw streams for /oauth/* and /mcp's own 64kb JSON parser.
    app.use("/v1", express.json({ limit: "16kb", strict: true }));

    let lastPrunedAt = -Infinity;
    const maybePrune = (time: number): void => {
      if (time - lastPrunedAt >= config.rateLimitWindowMs) {
        store.prune(time);
        lastPrunedAt = time;
      }
    };

    const clientKey = (req: Request): string => {
      const peer = peerAddress(req);
      if (config.trustedProxyPeer !== undefined && peer === config.trustedProxyPeer) {
        const cfHeader = req.get("cf-connecting-ip");
        if (cfHeader !== undefined) {
          const cfIp = normalizeIpLiteral(cfHeader);
          if (cfIp !== null) return cfIp;
        }
      }
      return peer;
    };

    const verifiedSessionAddress = (req: Request, time: number): Address | null => {
      const match = BEARER_SESSION_RE.exec(req.get("authorization") ?? "");
      if (!match) return null;
      const principal = store.session(match[1]!, time);
      return principal ? principal.address : null;
    };

    const enforceLimit = (res: express.Response, key: string, max: number, time: number): void => {
      maybePrune(time);
      const result = store.rateLimit(key, max, config.rateLimitWindowMs, time);
      if (!result.allowed) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.resetAt - time) / 1000))));
        throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again shortly.");
      }
    };

    const pauseRateMax = parseBoundedRateInt(
      agentEnv,
      "AGENT_PAUSE_RATE_MAX",
      DEFAULT_AGENT_PAUSE_RATE_MAX,
      MAX_AGENT_PAUSE_RATE_CEILING,
    );
    const pauseSessionRateMax = parseBoundedRateInt(
      agentEnv,
      "AGENT_PAUSE_SESSION_RATE_MAX",
      Math.max(DEFAULT_AGENT_PAUSE_SESSION_RATE_MAX, pauseRateMax * 2),
      MAX_AGENT_PAUSE_SESSION_RATE_CEILING,
    );

    const publicLimiter: RequestHandler = (req, res, next) => {
      try {
        // Sign-in is verified and rate-limited in POST /v1/session (post-verify per-wallet for valid proofs,
        // per-client for invalid/replayed proofs) so forged proofs never lock out a member's public key.
        if (isSignInRequest(req)) {
          next();
          return;
        }
        const time = now();
        const sessionAddress = verifiedSessionAddress(req, time);

        // Pure agent pause stays reachable under a shared-address flood ONLY when Authorization carries a
        // valid non-expired session, and enforces strict per-session-per-squadron and per-session pause
        // limits BEFORE any outbound membership RPC read (AG-12, AG-21).
        const pauseMultisig = purePauseMultisig(req);
        if (pauseMultisig !== null && sessionAddress !== null && agentHost!.isOffered(pauseMultisig)) {
          maybePrune(time);
          const deniedStatus = store.rateLimitStatus(`pause:denied:${sessionAddress}`, config.sessionRateLimitMax, time);
          if (!deniedStatus.allowed) {
            res.setHeader("Retry-After", String(Math.max(1, Math.ceil((deniedStatus.resetAt - time) / 1000))));
            throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again shortly.");
          }
          enforceLimit(res, `agent:pause:${pauseMultisig}:${sessionAddress}`, pauseRateMax, time);
          enforceLimit(res, `agent:pause:session:${sessionAddress}`, pauseSessionRateMax, time);
          res.locals.agentPauseRateChecked = true;
          next();
          return;
        }

        const bucketKey = sessionAddress !== null
          ? `public:session:${sessionAddress}`
          : `public:${clientKey(req)}`;
        enforceLimit(res, bucketKey, config.rateLimitMax, time);
        next();
      } catch (error) { next(error); }
    };

    app.use(publicLimiter);
    // Mount MCP OAuth and Streamable HTTP routers at '/' (outside /v1, keeping raw body streams).
    // Wrapping as 3-arg handlers ensures upstream errors (such as core's 429 rate-limit ApiError)
    // skip the sub-routers' own error handlers and flow to core's ApiError handler.
    app.use("/", (req, res, next) => mcp.auth.router(req, res, next));
    app.use("/", (req, res, next) => mcp.endpoint(req, res, next));
    app.get("/v1/health", async (_req, res) => {
      const health = options.health ? await options.health() : membership.health();
      res.json({ ...health, providers: [...health.providers, watcher.health()] } satisfies HealthResponse);
    });
    app.post("/v1/session", (req, res) => {
      const time = now();
      let verified;
      try {
        verified = auth.verifyProof(req.body);
      } catch (error) {
        enforceLimit(res, `session:invalid:${clientKey(req)}`, config.sessionRateLimitMax, time);
        throw error;
      }
      if (store.hasNonce(verified.address, verified.nonce)) {
        enforceLimit(res, `session:invalid:${clientKey(req)}`, config.sessionRateLimitMax, time);
        throw new HttpError(401, "SIGN_IN_REPLAYED", "This sign-in proof has already been used.");
      }
      enforceLimit(res, `session:ok:${verified.address}`, config.sessionRateLimitMax, time);
      res.json(auth.issueVerifiedSession(verified));
    });
    const mountedRoutes = await mountRoutes(app, options.routesDirectory ?? fileURLToPath(new URL("../routes/", import.meta.url)), core);
    if (watcherRuntime) app.use("/v1", watcherRuntime.router);
    app.use(notFound);
    app.use(errorHandler);
    let closing: Promise<void> | undefined;
    let agentStarted: Promise<unknown> | undefined;
    const host = agentHost;
    const intervalMs = options.agent?.intervalMs;
    return {
      app,
      core,
      mountedRoutes,
      notifications: watcher,
      mcp,
      agentHost: host,
      start() {
        watcher.start();
        // A schedule failure must not stop the server; each poll skips squadrons without eligible duties.
        agentStarted ??= host.start(intervalMs === undefined ? {} : { intervalMs }).catch(() => undefined);
      },
      close(): Promise<void> {
        return closing ??= (async () => {
          unsubscribeWatcher?.();
          try {
            // Stop the watcher before draining the agent host so no new watcher event is enqueued during shutdown.
            await watcher.close();
          } finally {
            try {
              await agentStarted;
              await host.close();
            } finally {
              store.close();
            }
          }
        })();
      },
    };
  } catch (error) {
    unsubscribeWatcher?.();
    try { await agentHost?.close(); } finally {
      try { await notifications?.close(); } finally { store.close(); }
    }
    throw error;
  }
}
