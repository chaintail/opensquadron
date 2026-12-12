/**
 * Test page support for S12 and S13: the real shell and screen over the offline data set, put into
 * one of the states a spec lists. Served by the Vite dev server; never part of a build.
 *
 * `window.__s12` (S13 uses the same handle) lets a test release a held load, fail every read, or
 * recover.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import { createFixtureProvider } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider, WATCH_STORAGE_KEY } from "../../../app/identity.tsx";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { WALLET_STORAGE_KEY } from "../../../app/wallet.tsx";
import { decodeBase58 } from "../../../app/address.ts";

export const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
export const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
export const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
export const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const WALLET_NAME = "Browser wallet";

export type Who = "wallet" | "watch" | "none";

interface Control {
  hold: boolean;
  fail: boolean;
  held: (() => void)[];
}

declare global {
  interface Window {
    __s12: { release(): void; failNow(): Promise<void>; recover(): void; client: QueryClient };
  }
}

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

export interface Scenario {
  data: FixtureData;
  /** The screen's path under the squadron: "members" or "health". */
  screen: "members" | "health";
  /** Reads stay pending until `release()`. */
  hold?: boolean;
  /** Every read fails from the start. */
  fail?: boolean;
  failure?: { name: DataHookName; error: Error };
  /** Who is acting: a connected wallet (the controller), a watched address, or nobody. */
  who?: Who;
  /** The key for `wallet` and `watch`. */
  key?: string;
}

export function mountHarness(s: Scenario): void {
  const control: Control = { hold: s.hold ?? false, fail: s.fail ?? false, held: [] };
  let failure = s.failure;
  const base = createFixtureProvider(s.data);
  const provider: DataProvider = {
    read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      if (control.fail) return Promise.reject(new Error("Both endpoints failed"));
      if (failure?.name === name) return Promise.reject(failure.error);
      if (!control.hold) return base.read(name, params, context);
      return new Promise((resolve, reject) => {
        control.held.push(() => base.read(name, params, context).then(resolve, reject));
      });
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false } } });
  window.__s12 = {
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
      failure = undefined;
    },
  };

  const who = s.who ?? "wallet";
  const key = s.key ?? CONTROLLER;
  localStorage.removeItem(WALLET_STORAGE_KEY);
  localStorage.removeItem(WATCH_STORAGE_KEY);
  if (who === "wallet") {
    localStorage.setItem(WALLET_STORAGE_KEY, JSON.stringify(WALLET_NAME));
    registerWallet(key);
  } else if (who === "watch") localStorage.setItem(WATCH_STORAGE_KEY, key);

  // The shell routes by path: open the squadron's screen in place of this file's path.
  history.replaceState(null, "", `/s/${s.data.snapshot.multisig}/${s.screen}${location.search}`);

  const root = document.getElementById("root");
  if (!root) throw new Error("harness.html has no #root");
  createRoot(root).render(
    <StrictMode>
      <SettingsProvider>
        <QueryClientProvider client={client}>
          <DataProviderRoot provider={provider}>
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
}
