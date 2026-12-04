/**
 * Test entry for the S06 spec: the application as main.tsx mounts it, with the local data set
 * bent into the state a case names. It is served by the development server only; the release
 * build has no entry that imports it. Cases: default, unpriced, old, empty, long, error, loading.
 *
 * `error` fails every read until `window.__readsRecover()` is called; `loading` holds every read
 * until `window.__readsRelease()` is called.
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureData, createFixtureProvider, FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";

declare global {
  interface Window {
    __readsRecover?: () => void;
    __readsRelease?: () => void;
  }
}

const params = new URLSearchParams(window.location.search);
const scenario = params.get("case") ?? "default";
const route = `/s/${FIXTURE_MULTISIG}/assets${params.has("vault") ? `?vault=${params.get("vault")}` : ""}`;
window.history.replaceState(null, "", route);

const MINUTE = 60_000;

function bend(data: FixtureData, name: string): FixtureData {
  const balances = data.overview.balances;
  const vault0 = data.snapshot.vaults[0]?.address;
  switch (name) {
    case "unpriced":
      balances.push({ holder: "vault", vaultIndex: 0, owner: vault0 as string, asset: { mint: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", symbol: "SBR", decimals: 6 }, amount: "1500000" });
      break;
    case "old":
      for (const b of balances) {
        if (b.asset.symbol === "SOL" && b.price) {
          b.price.observedAt -= 2 * MINUTE;
          if (b.price.sourceAt !== undefined) b.price.sourceAt -= 2 * MINUTE;
        }
      }
      break;
    case "empty":
      data.overview.balances = balances.filter((b) => !(b.vaultIndex === 0));
      data.positions = data.positions.filter((p) => p.owner !== vault0);
      break;
    case "long":
      for (const b of balances) {
        if (b.vaultIndex === 0 && b.holder === "vault" && b.asset.symbol === "USDC") {
          b.amount = "9876543210123456789";
          b.valueUsd = "9876543210123.456789";
        }
      }
      break;
    default:
      break;
  }
  return data;
}

function wrap(inner: DataProvider, name: string): DataProvider {
  if (name === "error") {
    let failing = true;
    window.__readsRecover = () => {
      failing = false;
    };
    return {
      async read(hook, p, ctx) {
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
  return inner;
}

const provider = wrap(createFixtureProvider(bend(createFixtureData(), scenario)), scenario);
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App dataProvider={provider} />
  </StrictMode>,
);
