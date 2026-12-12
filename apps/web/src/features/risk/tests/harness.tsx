/**
 * Test page for S21: the real shell and screen over the offline data set, put into one of the
 * states the spec lists. Served by the Vite dev server at
 * /src/features/risk/tests/harness.html?state=<state>; never part of a build.
 *
 * States: fixture (the data set as shipped), default (hedged 50%), unhedged, nospend, empty, high, long,
 * old, loading, error, watch. `window.__s21` lets a test release a held load, fail every read, or recover.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult, ExposureLine } from "@opensquadron/contracts";
import { calculateStress } from "@opensquadron/risk";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { WALLET_STORAGE_KEY } from "../../../app/wallet.tsx";
import { decodeBase58 } from "../../../app/address.ts";
import { SCENARIOS, withExposure } from "./data.ts";

export const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const WALLET_NAME = "Browser wallet";

const q = new URLSearchParams(location.search);
const state = q.get("state") ?? "default";
const wallet = state === "watch" ? null : (q.get("wallet") ?? CONTROLLER);

/** The offline data set, moved to the present so ages read as they would live. */
function dataFor(name: string): FixtureData {
  const d = createFixtureData();
  const now = Date.now();
  const age = name === "old" ? 5 * 60_000 : 4_000;
  const sol = d.risk.exposure[0] as ExposureLine;
  d.risk.observedAt = name === "future" ? now + 200_000 : now - age;
  const at = now - (name === "expired" ? 64_000 : 4_000);
  for (const price of [...Object.values(d.prices), ...d.overview.balances.map(b => b.price)]) {
    if (price) Object.assign(price, { observedAt: at, sourceAt: at });
  }
  if (name === "gap") {
    const primary = d.overview.balances.find(b => b.asset.mint === "SOL")!.price!;
    Object.assign(primary, {
      readings: [{ ...primary }, { ...primary, source: "coingecko", value: "144.05" }, { ...primary, source: "cmc", value: "143.95" }],
      disagreement: { limitBps: 100 },
    });
  }
  if (name === "missing-primary") {
    const native = d.overview.balances.find(b => b.asset.mint === "SOL")!;
    delete native.price;
    delete native.valueUsd;
  }
  if (name === "partial" || name === "unpriced") {
    const first = d.overview.balances[0]!;
    const unknown = {
      holder: first.holder, vaultIndex: first.vaultIndex, owner: first.owner, amount: "1",
      asset: { mint: CONTROLLER, symbol: "SOL", decimals: 9 },
    };
    if (name === "partial") d.overview.balances.push(unknown);
    else {
      d.overview.balances = [unknown];
      Object.assign(d.risk, { navUsd: "0", liquidReservesUsd: "0", exposure: [], concentration: [], stress: [] });
      return d;
    }
  }
  if (name === "fixture") return d;
  // The 50% hedge of the fixture, the stress rows the risk package computes for it.
  withExposure(d.risk, [sol], SCENARIOS);
  d.risk.monthlySpendUsd = "1900";
  d.risk.runwayMonths = "8.015";
  if (name === "unhedged") {
    withExposure(d.risk, [{ ...sol, perpUsd: "0", netUsd: sol.spotUsd, grossUsd: sol.spotUsd, navSharePct: "5.83" }], SCENARIOS);
  }
  if (name === "nospend") {
    delete d.risk.monthlySpendUsd;
    delete d.risk.runwayMonths;
  }
  if (name === "empty") {
    d.risk.exposure = [];
    d.risk.concentration = [{ asset: "USDC", sharePct: "100" }];
    d.risk.stress = calculateStress(d.risk.navUsd, [], SCENARIOS);
  }
  if (name === "high") {
    d.risk.concentration = [
      { asset: "SOL", sharePct: "62.4" },
      { asset: "USDC", sharePct: "37.6" },
    ];
  }
  if (name === "long") {
    Object.assign(d.risk, { navUsd: "12480915.27", liquidReservesUsd: "9480915.27", heldAtVenuesUsd: "1390029.4" });
    withExposure(d.risk, [{ asset: "SOL", spotUsd: "3967400.3", perpUsd: "-1493374.21", netUsd: "2474026.09", grossUsd: "5460774.51", navSharePct: "19.82" }], SCENARIOS);
  }
  return d;
}

interface Control {
  hold: boolean;
  fail: boolean;
  held: (() => void)[];
}
const control: Control = { hold: state === "loading", fail: state === "error", held: [] };

function controlled(base: DataProvider): DataProvider {
  return {
    read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      if (control.fail) return Promise.reject(new Error("Both endpoints failed"));
      if (state === "missing-primary" && name === "useRisk") return Promise.reject(new Error("SOL price unavailable"));
      if (!control.hold) return base.read(name, params, context);
      return new Promise((resolve, reject) => {
        control.held.push(() => base.read(name, params, context).then(resolve, reject));
      });
    },
  };
}

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false } } });

declare global {
  interface Window {
    __s21: { release(): void; failNow(): Promise<void>; recover(): void; client: QueryClient };
  }
}
window.__s21 = {
  client,
  release() {
    control.hold = false;
    for (const go of control.held.splice(0)) go();
  },
  async failNow() {
    control.fail = true;
    await client.refetchQueries();
  },
  recover() {
    control.fail = false;
  },
};

/** A wallet-standard wallet as an extension injects it, already approved for this page. */
function registerWallet(address: string): void {
  const publicKey = decodeBase58(address) ?? new Uint8Array(32);
  const chains = ["solana:mainnet", "solana:devnet"] as const;
  const listeners: ((e: unknown) => void)[] = [];
  let accounts: unknown[] = [];
  const account = { address, publicKey, chains, features: ["solana:signTransaction"], label: WALLET_NAME };
  const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIvPg==";
  const w = {
    version: "1.0.0",
    name: WALLET_NAME,
    icon,
    chains,
    get accounts() {
      return accounts;
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          accounts = [account];
          for (const l of listeners) l({ accounts });
          return { accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          accounts = [];
          for (const l of listeners) l({ accounts });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: string, l: (e: unknown) => void) => {
          listeners.push(l);
          return () => listeners.splice(listeners.indexOf(l), 1);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async () => {
          throw new Error("This page signs nothing");
        },
      },
    },
  };
  const callback = ({ register }: { register: (x: unknown) => void }) => register(w);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
}

const data = dataFor(state);
if (wallet) {
  localStorage.setItem(WALLET_STORAGE_KEY, JSON.stringify(WALLET_NAME));
  registerWallet(wallet);
} else localStorage.removeItem(WALLET_STORAGE_KEY);

// The shell routes by path: open the squadron's risk page in place of this file's path.
history.replaceState(null, "", `/s/${data.snapshot.multisig}/risk${location.search}`);

const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root");
createRoot(root).render(
  <StrictMode>
    <SettingsProvider>
      <QueryClientProvider client={client}>
        <DataProviderRoot provider={controlled(createFixtureProvider(data))}>
          <IdentityProvider>
            <RouterProvider routes={routes}>
              <Shell />
            </RouterProvider>
          </IdentityProvider>
        </DataProviderRoot>
      </QueryClientProvider>
    </SettingsProvider>
  </StrictMode>,
);
