/**
 * Test page for S05: the real shell and screen over the offline data set, put into one of the
 * states the spec lists. Served by the Vite dev server at
 * /src/features/overview/tests/harness.html?state=<state>; never part of a build.
 *
 * States: default, watch, loading, cached, empty, error, long, health, many, unread (every read fails from the start).
 * `window.__s05` lets a test release a held load, fail every read, or recover.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import { createFixtureData, createFixtureProvider, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider, WATCH_STORAGE_KEY } from "../../../app/identity.tsx";
import { LiveDataError } from "../../../data/live/errors.ts";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { MemberSessionProvider } from "../../connect/MemberSessionProvider.tsx";
import { Shell } from "../../../app/Shell.tsx";
import { WALLET_STORAGE_KEY } from "../../../app/wallet.tsx";
import { sparse } from "./sparse.ts";
import { decodeBase58 } from "../../../app/address.ts";

export const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const WALLET_NAME = "Browser wallet";

const q = new URLSearchParams(location.search);
const state = q.get("state") ?? "default";
const wallet = state === "watch" || state === "watch-key" ? null : (q.get("wallet") ?? CONTROLLER);

/** The offline data set, moved to the present so ages read as they would live. */
function dataFor(name: string): FixtureData {
  const d = createFixtureData();
  const now = Date.now();
  const shift = now - FIXTURE_OBSERVED_AT - 4_000;
  const age = name === "cached" ? 3 * 60_000 : 4_000;
  const restamp = <T extends { observedAt: number; sourceAt?: number; stale: boolean }>(r: T): T => ({
    ...r,
    observedAt: now - age,
    sourceAt: now - age,
    stale: name === "cached",
  });
  d.overview.observedAt += shift;
  d.overview.balances = d.overview.balances.map((b) => (b.price ? { ...b, price: restamp(b.price) } : b));
  if (name === "mixed-clocks" || name === "price-boundary") {
    d.overview.balances[0]!.price!.observedAt = now - 60_000;
    if (name === "mixed-clocks") d.overview.balances[1]!.price!.sourceAt = now + 1;
  }
  d.prices = Object.fromEntries(Object.entries(d.prices).map(([k, r]) => [k, restamp(r)]));
  d.proposals = d.proposals.map((p) => {
    if (p.index === "5") {
      const executableAt = now - 30_000;
      const refreshed = { ...p, executableAt, statusAt: executableAt - d.snapshot.timeLockSec * 1000 };
      if (name !== "locked") delete refreshed.executeCheck;
      if (name === "blocked") refreshed.read = { ...p.read, match: false };
      return refreshed;
    }
    return { ...p, statusAt: p.statusAt + shift, executableAt: p.executableAt === undefined ? undefined : p.executableAt + shift };
  });
  if (name === "payments") {
    const line = d.proposals.find(p => p.index === "2")!.actions.find(a => a.kind === "transfer")!;
    const pending = d.proposals.find(p => p.index === "6")!;
    d.proposals = [{ ...pending, actions: [{ ...line, amount: "0.000000001" }, { ...line, amount: "3" }] }];
  }
  if (name === "blocked" || name === "locked") d.proposals = d.proposals.filter(p => p.index === "5");
  Object.assign(d.overview, { dayChangeUsd: "-212.40", dayChangePct: "-1.26", monthlySpendUsd: "2000", runwayMonths: "7.615" });
  if (["empty", "unfunded", "health-error"].includes(name)) d.proposals = d.proposals.filter((p) => p.status !== "active" && p.status !== "approved");
  if (name === "unfunded" || name === "unpriced") {
    d.snapshot.vaults = d.snapshot.vaults.slice(0, 1);
    const b = d.overview.balances[0]!;
    d.overview = {
      snapshot: d.snapshot, navUsd: "0", exposure: [], liquidReservesUsd: "0", pendingCount: 0, observedAt: now,
      balances: name === "unfunded" ? [{ ...b, amount: "0", valueUsd: "0" }] : [{ ...b, asset: { ...b.asset, mint: CONTROLLER }, price: undefined, valueUsd: undefined }],
    };
    d.positions = [];
  }
  if (name === "gap") {
    const price = d.overview.balances.find(b => b.asset.mint === "SOL")!.price!;
    Object.assign(price, {
      readings: [{ ...price }, { ...price, value: "139.20", source: "coingecko" }, { ...price, value: "142.35", source: "cmc" }],
      disagreement: { limitBps: 100 },
    });
  }
  if (name === "partial") {
    const b = d.overview.balances[0]!;
    d.overview.balances.push({ ...b, asset: { ...b.asset, mint: CONTROLLER }, price: undefined, valueUsd: undefined });
  }
  if (name === "known-spend") {
    delete d.overview.dayChangeUsd;
    delete d.overview.dayChangePct;
    localStorage.setItem(`opensquadron.risk.spend.${d.snapshot.multisig}`, "2200");
  }
  if (name === "long") Object.assign(d.overview, { navUsd: "12480915.27", liquidReservesUsd: "9480915.27" });
  if (name === "many") {
    const six = d.proposals.find((p) => p.index === "6")!;
    for (const index of ["9", "10", "11"]) d.proposals.push({ ...six, index, statusAt: now - Number(index) * 60_000 });
  }
  if (name === "health") d.health = [...d.health, { check: "H4", verdict: "stop", title: "One key can approve alone", code: "HEALTH", inputs: {}, sources: [] }];
  if (name.startsWith("sparse")) sparse(d);
  if (name === "sparse-mismatch") d.overview.balances.find(row => row.vaultIndex === 7)!.owner = CONTROLLER;
  return d;
}

interface Control {
  hold: boolean;
  fail: boolean;
  recovered: boolean;
  held: (() => void)[];
}
const reads: Partial<Record<DataHookName, number>> = {};
const control: Control = { hold: ["loading", "hold-venue", "hold-price"].includes(state), fail: state === "unread", recovered: false, held: [] };

function controlled(base: DataProvider): DataProvider {
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      reads[name] = (reads[name] ?? 0) + 1;
      if (control.fail) return Promise.reject(new Error("Both endpoints failed"));
      if (!control.recovered) {
        if (state === "rate" || state === "retrying") return Promise.reject(new LiveDataError("RATE_LIMITED", "Server read failed (429)"));
        if (state === "behind") return Promise.reject(new LiveDataError("ENDPOINT_BEHIND", "Waiting for chain"));
        if ((["balance-error", "sparse-error", "sparse-no-read"].includes(state) && name === "useOverview") ||
            (state === "sparse-no-read" && name === "useBalances") ||
            (state === "proposals-error" && name === "useProposals") ||
            (state === "health-error" && name === "useHealth") ||
            (state === "positions-error" && name === "usePositions")) return Promise.reject(new Error("Unavailable"));
      }
      const treasury = name === "useOverview" || (name === "usePositions" && state !== "hold-price");
      if (treasury && state === "slow-venue" && "multisig" in params && params.multisig === data.snapshot.multisig) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      }
      if (!control.hold || (state !== "loading" && !treasury)) return base.read(name, params, context);
      return new Promise((resolve, reject) => {
        control.held.push(() => base.read(name, params, context).then(resolve, reject));
      });
    },
  };
}

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: state === "retrying" ? 1 : false, retryDelay: 1500, refetchOnWindowFocus: false } } });

declare global {
  interface Window {
    __s05: {
      release(): void;
      failNow(): Promise<void>;
      recover(): void;
      client: QueryClient;
      reads: typeof reads;
      swapRegistered: boolean;
      changeAccount?(address: string | null, beforeAdapter?: boolean): void;
    };
  }
}
window.__s05 = {
  client,
  reads,
  swapRegistered: routes.some((r) => r.path === "/s/:multisig/swap"),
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
    control.recovered = true;
  },
};

/** A wallet-standard wallet as an extension injects it, already approved for this page. */
function registerWallet(address: string): void {
  const publicKey = decodeBase58(address) ?? new Uint8Array(32);
  const chains = ["solana:mainnet", "solana:devnet"] as const;
  const listeners: ((e: unknown) => void)[] = [];
  let accounts: unknown[] = [];
  const account = { address, publicKey, chains, features: ["solana:signTransaction"], label: WALLET_NAME };
  window.__s05.changeAccount = (next, beforeAdapter) => {
    const changed = next ? [{ ...account, address: next, publicKey: decodeBase58(next) }] : [];
    if (!beforeAdapter) accounts = changed;
    for (const listener of [...listeners]) listener({ accounts: changed });
  };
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
if (state === "watch-key") localStorage.setItem(WATCH_STORAGE_KEY, CONTROLLER);
if (wallet) {
  localStorage.setItem(WALLET_STORAGE_KEY, JSON.stringify(WALLET_NAME));
  registerWallet(wallet);
} else localStorage.removeItem(WALLET_STORAGE_KEY);

// The shell routes by path: open the squadron's overview in place of this file's path.
history.replaceState(null, "", `/s/${data.snapshot.multisig}${location.search}`);

const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root");
// Match App's provider order. StrictMode replays the feature effects while the
// wallet adapter retains its account-change subscription.
createRoot(root).render(
  <SettingsProvider>
    <IdentityProvider>
      <StrictMode>
        <MemberSessionProvider>
          <QueryClientProvider client={client}>
            <DataProviderRoot provider={controlled(createFixtureProvider(data))}>
              <RouterProvider routes={routes}>
                <Shell />
              </RouterProvider>
            </DataProviderRoot>
          </QueryClientProvider>
        </MemberSessionProvider>
      </StrictMode>
    </IdentityProvider>
  </SettingsProvider>,
);
