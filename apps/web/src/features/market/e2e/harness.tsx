/**
 * Test entry for the S16 and S17 specs: the application as main.tsx mounts it, with the local data
 * set bent into the state a case names. Served by the development server only; the release build
 * has no entry that imports it.
 *
 * Query: `case` (see scenarios.ts, plus `error`, `loading`, `noglobal`), `page` (market, asset,
 * sources), `symbol` for the asset page, `server` for a market server whose call list replaces the
 * local one.
 *
 * `error` fails every read until `window.__readsRecover()` is called; `loading` holds every read
 * until `window.__readsRelease()` is called; `noglobal` fails only the global figures.
 */
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { PriceSource } from "../../../data/market/PriceSource.tsx";
import { App } from "../../../app/App.tsx";
import { createFixtureProvider, FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { liveMarket } from "../../../data/live/market.ts";
import { bend } from "./scenarios.ts";

declare global {
  interface Window {
    __readsRecover?: () => void;
    __readsRelease?: () => void;
    __reads?: string[];
  }
}

const params = new URLSearchParams(window.location.search);
const scenario = params.get("case") ?? "default";
const page = params.get("page") ?? "market";
const symbol = params.get("symbol") ?? "SOL";
const server = params.get("server") === "http://127.0.0.1:4191" ? "http://127.0.0.1:4191" : null;
const base = `/s/${FIXTURE_MULTISIG}`;
window.history.replaceState(null, "", page === "asset" ? `${base}/market/${symbol}` : page === "sources" ? `${base}/data-sources` : `${base}/market`);
window.__reads = [];

function wrap(inner: DataProvider, name: string): DataProvider {
  const log = async (hook: string) => void window.__reads?.push(hook);
  if (name === "error") {
    let failing = true;
    window.__readsRecover = () => {
      failing = false;
    };
    return {
      async read(hook, p, ctx) {
        await log(hook);
        if (failing) throw new Error("Reads are down");
        return inner.read(hook, p, ctx);
      },
    };
  }
  if (name === "loading") {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    window.__readsRelease = release;
    return {
      async read(hook, p, ctx) {
        await gate;
        return inner.read(hook, p, ctx);
      },
    };
  }
  if (name === "noglobal" || name === "empty") {
    return {
      async read(hook, p, ctx) {
        if (hook === "useGlobalMarket") throw new Error("This market data needs a provider key that this server does not hold.");
        return inner.read(hook, p, ctx);
      },
    };
  }
  if (name === "callsdown") {
    let failing = true;
    window.__readsRecover = () => {
      failing = false;
    };
    return {
      async read(hook, p, ctx) {
        if (hook === "useCallLog" && failing) throw new Error("Reads are down");
        return inner.read(hook, p, ctx);
      },
    };
  }
  return inner;
}

/** With `server`, the call list comes over the wire from that server, as the release build reads it. */
function remote(inner: DataProvider, url: string | null): DataProvider {
  if (!url) return inner;
  return {
    async read(hook, p, ctx) {
      if (hook === "useCallLog") return liveMarket({ serverUrl: url }, ctx.signal).calls() as never;
      return inner.read(hook, p, ctx);
    },
  };
}

const provider = wrap(remote(createFixtureProvider(bend(scenario)), server), scenario);
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <PriceSource server={scenario === "hosted" ? "http://127.0.0.1:4191" : ""}><App dataProvider={provider} /></PriceSource>
  </StrictMode>,
);
