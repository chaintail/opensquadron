import { fileURLToPath } from "node:url";
import express from "express";
import type { RequestHandler } from "express";
import type { HealthResponse } from "@opensquadron/contracts";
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
import type { AgentHost } from "../agent-host/runner/index.ts";

export interface CoreServices {
  config: ServerConfig;
  store: Store;
  auth: Auth;
}

export interface AppOptions {
  routesDirectory?: string;
  now?: () => number;
  fetcher?: typeof fetch;
  readMember?: MemberReader;
  health?: () => HealthResponse | Promise<HealthResponse>;
  notifications?: NotificationOptions;
  mcp?: McpHostOptions;
  /** Agent schedule: `env` defaults to `process.env`; no host runs without `AGENT_KEY_SECRET`. */
  agent?: { env?: NodeJS.ProcessEnv; intervalMs?: number };
}

export async function createApp(config: ServerConfig, options: AppOptions = {}) {
  const now = options.now ?? Date.now;
  const store = new Store(config.databasePath);
  let notifications: ReturnType<typeof configureNotifications> | undefined;
  let agentHost: AgentHost | undefined;
  try {
    const membership = new MembershipReader(config, options.fetcher, now);
    const readMember = options.readMember ?? membership.readMember;
    const auth = new Auth(config, store, readMember, now);
    const core: CoreServices = { config, store, auth };
    notifications = configureNotifications(core, options.notifications, options.fetcher, now);
    const mcp = configureMcp(core, readMember, options.mcp, options.fetcher, now);
    const watcher = notifications;
    agentHost = (await import("./agent.ts")).createServerAgentHost(core, options.agent?.env ?? process.env);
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
    let lastPrunedAt = -Infinity;
    const limit = (scope: string, max: number): RequestHandler => (req, res, next) => {
      try {
        const time = now();
        if (time - lastPrunedAt >= config.rateLimitWindowMs) { store.prune(time); lastPrunedAt = time; }
        const result = store.rateLimit(`${scope}:${req.socket.remoteAddress ?? "local"}`, max, config.rateLimitWindowMs, time);
        if (!result.allowed) {
          res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.resetAt - time) / 1000))));
          throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again shortly.");
        }
        next();
      } catch (error) { next(error); }
    };
    app.use(limit("public", config.rateLimitMax));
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
    // Mount MCP OAuth and Streamable HTTP routers at '/' before core's 16kb JSON body parser
    // (preserving form-encoded OAuth token/revocation streams and MCP's 64kb auth-first JSON parser).
    // Wrapping as 3-arg handlers ensures upstream errors (such as core's 429 rate-limit ApiError)
    // skip the sub-routers' own error handlers and flow to core's ApiError handler.
    app.use("/", (req, res, next) => mcp.auth.router(req, res, next));
    app.use("/", (req, res, next) => mcp.endpoint(req, res, next));
    app.post("/v1/session", limit("session", config.sessionRateLimitMax));
    app.use(express.json({ limit: "16kb", strict: true }));
    app.get("/v1/health", async (_req, res) => {
      const health = options.health ? await options.health() : membership.health();
      res.json({ ...health, providers: [...health.providers, watcher.health()] } satisfies HealthResponse);
    });
    app.post("/v1/session", (req, res) => { res.json(auth.exchange(req.body)); });
    const mountedRoutes = await mountRoutes(app, options.routesDirectory ?? fileURLToPath(new URL("../routes/", import.meta.url)), core);
    if (watcher.runtime) app.use("/v1", watcher.runtime.router);
    app.use(notFound);
    app.use(errorHandler);
    let closing: Promise<void> | undefined;
    let agentStarted: Promise<unknown> | undefined;
    const host = agentHost;
    const intervalMs = options.agent?.intervalMs;
    return { app, core, mountedRoutes, notifications: watcher, mcp, agentHost: host,
      start() {
        watcher.start();
        // A schedule failure must not stop the server; each poll skips squadrons without a key or policy.
        agentStarted ??= host?.start(intervalMs === undefined ? {} : { intervalMs }).catch(() => undefined);
      },
      close(): Promise<void> {
        return closing ??= (async () => {
          try { await agentStarted; await host?.close(); } finally {
            try { await watcher.close(); } finally { store.close(); }
          }
        })();
      } };
  } catch (error) {
    try { await notifications?.close(); } finally { store.close(); }
    throw error;
  }
}
