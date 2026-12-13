import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { setImmediate, setTimeout } from "node:timers/promises";
import express from "express";
import type { BrowserContext } from "@playwright/test";
import { createApp, loadConfig } from "../../../apps/server/src/core/index.ts";
import { AGENT_NOT_OFFERED_STATUS } from "../../../apps/server/src/routes/agent/index.ts";
import { READ_METHODS } from "../../../apps/server/src/routes/rpc/index.ts";
import { injection, type HistoryMode } from "./capacityRoutes/rpc/index.ts";
import { addresses, capacityLedger, listing, multisig, native, time, type Call, type LedgerSize } from "./capacityLedger.ts";

export type Fault = "none" | "blocked" | "busy" | "first" | "index" | "disagree" | "transient" | "lag" | "archiveLag";
const providers = ["helius", "orbitflare"].map(name => ({ name, url: `https://${name}.invalid/` }));
function counters() {
  return {
    primary: 0, projections: 0, replies: 0, publicLimit: 0, proxyLimit: 0, busy: 0, unavailable: 0,
    auxiliary: 0, auxiliaryLimited: 0, marketPrices: 0, marketComposite: 0, marketHistory: 0, agentLookups: 0,
    historyAbsent: 0, historyUnavailable: 0, historyBusy: 0, historyOk: 0, historyRetryMs: 0,
    retrySeconds: 0, queueMs: 0, forwarded: 0, blocked: 0, throttled: 0, fallback: 0,
    listings: 0, proposals: 0, transactions: 0, secondaryProposals: 0, secondaryTransactions: 0,
    primaryKeys: 0, secondary: 0, secondaryKeys: 0, secondaryDenied: 0, lagged: 0, prices: 0, peak: 0,
    methods: {} as Record<string, number>, faults: 0,
  };
}
const port = process.env.OSQ_CAPACITY_PORT === "5819" ? 5819 : 5817;
export const origin = `http://127.0.0.1:${port}`;

export async function serve(
  context: BrowserContext, www: string, size: LedgerSize, historyMode: HistoryMode = "available",
  clock: "fixed" | "wall" = "fixed",
) {
  const ledger = capacityLedger(size);
  const hit = () => ({ proposals: new Set<number>(), transactions: new Set<number>() });
  const seen = { primary: hit(), secondary: hit() };
  let counted = { primary: hit(), secondary: hit() };
  let metrics = counters();
  let firstHistory = 0;
  let unequal = 0;
  let hold: { side: "primary" | "secondary"; index: number; waiting: boolean; pending: PromiseWithResolvers<void> } | undefined;
  let now = time, fault: Fault = "none", inFlight = 0, last = performance.now();
  const readTime = () => clock === "wall" ? Date.now() : now;
  const activity = () => { last = performance.now(); };
  function note(call: Call, side: keyof typeof seen) {
    const keys = addresses(call);
    const key = side === "primary" ? "primaryKeys" : "secondaryKeys";
    metrics[key] = Math.max(metrics[key], keys.length);
    for (const address of keys) {
      const proposal = ledger.proposals.get(address);
      const tx = ledger.transactions.get(address);
      if (proposal !== undefined) {
        seen[side].proposals.add(proposal);
        counted[side].proposals.add(proposal);
      }
      if (tx !== undefined) {
        seen[side].transactions.add(tx);
        counted[side].transactions.add(tx);
      }
    }
  }

  // No outbound operation is possible. The actual queue, cache, failover and
  // limits use defaults. Only the clock and provider responses are controlled.
  const config = loadConfig({ PORT: String(port), DATABASE_PATH: ":memory:", SIWS_ORIGIN: origin });
  const runtime = await injection.run({
    providers, history: historyMode, env: {}, now: readTime,
    sleep: async ms => {
      metrics.queueMs += ms;
      if (clock === "wall") await setTimeout(ms);
      else { now += ms; await setImmediate(); }
    },
    fetcher: async (url, init) => {
      const provider = providers.findIndex(p => p.url === String(url));
      try {
        assert.ok(provider >= 0);
        const call: Call = JSON.parse(String(init?.body));
        assert.ok(!Array.isArray(call) && READ_METHODS.includes(call.method));
        await setImmediate();
        if (provider === 1) metrics.fallback++;
        if (fault === "busy" || (fault === "transient" && metrics.throttled < 2)) {
          metrics.throttled++;
          return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
        }
        if (fault === "blocked" || (fault === "first" && provider === 0) || (fault === "index" && listing(call))) {
          metrics.blocked++;
          return new Response(null, { status: 403 });
        }
        // Stop on a chosen payload outside the newest browsing window.
        if (hold?.side === "primary" && addresses(call).some(k => ledger.transactions.get(k) === hold!.index)) {
          hold.waiting = true;
          await hold.pending.promise;
        }
        const result = ledger.answer(call);
        if (listing(call)) metrics.listings++;
        note(call, "primary");
        metrics.forwarded++;
        return Response.json(result);
      } catch (error) {
        metrics.faults++;
        throw error;
      }
    },
  }, () => createApp(config, {
    routesDirectory: fileURLToPath(new URL("./capacityRoutes/", import.meta.url)),
    now: readTime, agent: { env: {} },
    fetcher: async () => { metrics.faults++; throw new Error("Unplanned server dependency"); },
  }));
  assert.deepEqual(runtime.mountedRoutes, ["rpc"]);
  const app = express();
  app.use((req, res, next) => {
    if (!req.path.startsWith("/v1/")) return next();
    const rpc = req.path === "/v1/rpc";
    const history = req.path === "/v1/market/history";
    const agent = req.path === `/v1/squadrons/${multisig}/agent`;
    if (!rpc) {
      metrics.auxiliary++;
      if (req.path === "/v1/market/prices") metrics.marketPrices++;
      else if (req.path === "/v1/market/composite") metrics.marketComposite++;
      else if (history) {
        metrics.marketHistory++;
        if (metrics.marketHistory === 1) firstHistory = performance.now();
        if (metrics.marketHistory === 2) metrics.historyRetryMs = Math.round(performance.now() - firstHistory);
      }
      else if (agent) metrics.agentLookups++;
      else metrics.faults++;
    } else {
      metrics.primary++;
      if (req.get("X-OpenSquadron-Projection") === "1") metrics.projections++;
      metrics.peak = Math.max(metrics.peak, ++inFlight);
    }
    activity();
    res.once("finish", () => {
      activity();
      if (!rpc) {
        if (history && res.locals.marketDelay && res.statusCode === 429 && res.get("Retry-After") === "2") metrics.historyBusy++;
        else if (res.statusCode === 429) metrics.auxiliaryLimited++;
        else if (history && res.statusCode === 503 && historyMode === "keyless") metrics.historyAbsent++;
        else if (history && res.statusCode === 503 && historyMode === "temporary") metrics.historyUnavailable++;
        else if (history && res.statusCode === 200) metrics.historyOk++;
        else if (res.statusCode !== (agent ? AGENT_NOT_OFFERED_STATUS : 200)) metrics.faults++;
        return;
      }
      inFlight--;
      const method = req.body?.method;
      if (!READ_METHODS.includes(method)) { metrics.faults++; return; }
      metrics.methods[method] = (metrics.methods[method] ?? 0) + 1;
      if (res.statusCode === 200) metrics.replies++;
      else if (res.statusCode === 429) {
        const retry = Number(res.get("Retry-After"));
        if (!(retry >= 1)) metrics.faults++;
        metrics.retrySeconds = Math.max(metrics.retrySeconds, retry);
        if (!res.locals.enteredProxy) metrics.publicLimit++;
        else if (res.locals.refusedReservation) metrics.proxyLimit++;
        else metrics.busy++;
      } else if (res.statusCode === 502) metrics.unavailable++;
      else metrics.faults++;
    });
    runtime.app(req, res);
  });
  app.use(express.static(www, { dotfiles: "deny", redirect: false }));
  app.get(/^\/s\//, (_req, res) => res.sendFile("index.html", { root: www, dotfiles: "deny" }));
  const server = createServer(app);
  const close = async () => {
    hold?.pending.resolve();
    if (server.listening) await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await runtime.close();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async route => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin === origin) {
        if (request.method() === "GET") return route.continue();
        if (request.method() === "POST" && u.pathname === "/v1/rpc" &&
            READ_METHODS.includes(request.postDataJSON()?.method)) return route.continue();
        metrics.faults++;
        return route.abort();
      }
      const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
      if (u.origin === "https://solana-rpc.publicnode.com") {
        if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
        activity();
        const call = request.postDataJSON() as Call;
        metrics.secondary++;
        if (!READ_METHODS.includes(call.method) || Array.isArray(call)) { metrics.faults++; return route.abort(); }
        if (["getProgramAccounts", "getTokenAccountsByOwner"].includes(call.method) || addresses(call).length > 10) {
          metrics.secondaryDenied++;
          return route.fulfill({ status: 403, headers: cors });
        }
        const floor = (call.params?.[1] as { minContextSlot?: number } | undefined)?.minContextSlot;
        const stalled = fault === "lag" && floor && floor > 200;
        const archive = fault === "archiveLag" && addresses(call).some(k => ledger.transactions.has(k));
        if (call.method === "getMultipleAccounts" && (stalled || archive)) {
          metrics.lagged++;
          return route.fulfill({ headers: cors, json: {
            jsonrpc: "2.0", id: call.id, error: {
              code: -32016, message: "Minimum context slot has not been reached", data: { contextSlot: floor && floor > 200 ? floor - 200 : 390_000_000 },
            },
          } });
        }
        try {
          const different = fault === "disagree" && addresses(call).includes(multisig);
          if (different) unequal++;
          const json = ledger.answer(call, fault === "disagree");
          note(call, "secondary");
          // Stall the browser's independent read after capturing its old reply.
          // The public server can finish every HTTP request before navigation.
          if (hold?.side === "secondary" && addresses(call).some(k => ledger.transactions.get(k) === hold!.index)) {
            hold.waiting = true;
            await hold.pending.promise;
          }
          return route.fulfill({ json, headers: cors });
        } catch {
          metrics.faults++;
          return route.abort();
        }
      }
      if (u.origin === "https://lite-api.jup.ag" && u.pathname === "/price/v3" && u.searchParams.get("ids")?.split(",").includes(native)) {
        metrics.prices++;
        return route.fulfill({ json: { [native]: { usdPrice: 100 } }, headers: cors });
      }
      return route.abort();
    });
    await context.addInitScript(serverUrl => {
      if (location.origin === serverUrl) localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
        version: 1, network: "mainnet-beta", rpcPrimary: null, rpcSecondary: null, serverUrl, explorer: "solscan",
      }));
    }, origin);
    return {
      ledger, config, seen, close,
      mode(next: Fault) { fault = next; },
      unequalReplies: () => unequal,
      holdStrictRead(side: "primary" | "secondary" = "primary", index = 500) {
        assert.ok(!hold);
        const pending = Promise.withResolvers<void>();
        hold = { side, index, waiting: false, pending };
        return {
          waiting: () => hold?.waiting === true,
          release: () => { hold = undefined; pending.resolve(); },
        };
      },
      now: readTime,
      advance(ms: number) { assert.equal(clock, "fixed"); now += ms; },
      // A fresh local window only. One weighted seed isolates the RPC
      // reservation boundary without generating a load test.
      reserveControlReads() {
        assert.equal(clock, "fixed");
        const outcome = runtime.core.store.reserveRateLimits([
          { key: "rpc:read:127.0.0.1", cost: 239, max: 240 },
        ], config.rateLimitWindowMs, now);
        assert.ok(outcome.allowed);
      },
      metrics: () => metrics,
      idle: () => inFlight === 0 && performance.now() - last > 325,
      observedHistory: () => firstHistory > 0 && performance.now() - firstHistory >= 12_000,
      collect() {
        const row = metrics;
        row.proposals = counted.primary.proposals.size;
        row.transactions = counted.primary.transactions.size;
        row.secondaryProposals = counted.secondary.proposals.size;
        row.secondaryTransactions = counted.secondary.transactions.size;
        counted = { primary: hit(), secondary: hit() };
        metrics = counters();
        return row;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
