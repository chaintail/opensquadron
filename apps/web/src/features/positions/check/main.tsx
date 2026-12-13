/**
 * Development server only: the whole app with the local data set edited into one S19 state, for the
 * browser check (positions.check.ts). Open /src/features/positions/check/index.html?state=<name>.
 * Not part of a build: vite builds from apps/web/index.html, which never imports this file.
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { WATCH_STORAGE_KEY } from "../../../app/identity.tsx";
import type { DataProvider } from "../../../data/api/index.ts";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import { STATES, editData } from "./states.ts";
import type { StateName } from "./states.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { installCloseTestSource } from "../fixturePort.ts";
import { createClosePort } from "../livePort.ts";
import type { PerpPosition, Rpc, SquadronSnapshot } from "@opensquadron/contracts";

const q = new URLSearchParams(location.search);
const state = (q.get("state") ?? "default") as StateName;
if (!STATES.includes(state)) throw new Error(`Unknown state ${state}`);

const margin = (window as { __marginFixture?: { snapshot: SquadronSnapshot; endpoints: string[] } }).__marginFixture;
localStorage.setItem(STORAGE_KEY, JSON.stringify({
  version: 1, network: "mainnet-beta", serverUrl: q.has("hosted") ? location.origin : "", theme: q.get("theme") ?? "day",
  ...(margin && { rpcPrimary: margin.endpoints[0], rpcSecondary: margin.endpoints[1] }),
}));
installSigningNetwork();
const data = editData(createFixtureData(), state);
if (margin) {
  data.snapshot = data.overview.snapshot = margin.snapshot;
  data.proposals = [];
  installCloseTestSource(createClosePort);
}
for (const market of data.markets) {
  for (const reading of [market.mark, market.carryAprPct]) reading.sourceAt = reading.observedAt = Date.now() - (state === "stale" ? 125_000 : 0);
}
const host = window as unknown as {
  __s20Member?: { address: string };
  __s19Bank?: (address: string) => Promise<{ multisig: string; vault: string; position: PerpPosition; now: number }>;
  __s19Call: (method: string, args: unknown[]) => Promise<unknown>;
};
if (host.__s20Member && !host.__s19Bank) {
  data.snapshot.members[0] = { ...data.snapshot.members[0]!, key: host.__s20Member.address, initiate: true };
  data.overview.snapshot = data.snapshot;
}
if (host.__s19Bank && host.__s20Member) {
  const key = host.__s20Member.address;
  const { multisig, vault, position, now } = await host.__s19Bank(key);
  data.snapshot = {
    ...data.snapshot, multisig, transactionIndex: "0", staleTransactionIndex: "0", timeLockSec: 0, threshold: 1,
    members: [{ ...data.snapshot.members[0]!, key, initiate: !q.has("viewer"), vote: true, execute: true }],
    vaults: [{ index: 0, address: vault }],
  };
  data.overview.snapshot = data.snapshot;
  data.positions = [position];
  data.proposals = [];
  data.venueStatus[position.venue] = { ...data.venueStatus[position.venue], tradable: true, closePath: true, onboarded: true, reasons: [] };
  if (position.venue === "phoenix" && q.has("missingProof")) {
    data.venueStatus.phoenix = { ...data.venueStatus.phoenix, tradable: false, reasons: ["G-X1b (proof/gates/x1b.json): gate evidence is missing"] };
  }
  for (const market of data.markets) if (market.venue === position.venue && market.symbol === position.symbol) {
    market.mark.value = position.markPrice;
  }
  const methods = ["getAccount", "getAccounts", "readVerified", "getLatestBlockhash", "simulate", "send", "getSignatureStatuses"];
  const rpc = { endpoint: "local:a", ...Object.fromEntries(methods.map(name => [name, (...args: unknown[]) =>
    host.__s19Call(name, args)])) } as Rpc;
  installCloseTestSource(deps => createClosePort({ ...deps, rpc, now: () => now }));
}
// `?close=refused|endpoints|error`: how the local close source stops after the hold.
const closeStop = q.get("close");
if (closeStop) (globalThis as { __s19Close?: string }).__s19Close = closeStop;
const base = createFixtureProvider(data);
const provider: DataProvider = {
  read(name, params, context) {
    if (name === "useVenueMarkets" && q.has("partial")) return Promise.reject(new Error("Market data unavailable"));
    if (name === "usePositions" && state === "loading") return new Promise(() => {});
    if (name === "usePositions" && state === "error") return Promise.reject(new Error("Jupiter Perps did not answer"));
    if (name === "usePositions" && state === "empty" && q.has("idle")) {
      const debt = q.get("idle") === "debt";
      context.idleBalances?.([{
        holder: "phoenix", vaultIndex: 0, owner: data.snapshot.vaults[0]!.address,
        asset: { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 },
        amount: debt ? "0" : "50000001", valueUsd: debt ? "-0.000001" : "50.000001",
        ...(margin && { amount: "50000000", valueUsd: "50" }),
        price: { source: "phoenix", value: "1", observedAt: Date.now(), stale: q.get("idle") === "stale",
          ...(margin && { slot: margin.snapshot.slot }) },
      }]);
    }
    return base.read(name, params, context);
  },
};

try {
  if (state === "watch") localStorage.setItem(WATCH_STORAGE_KEY, data.snapshot.vaults[0]!.address);
  else localStorage.removeItem(WATCH_STORAGE_KEY);
} catch {
  // storage unavailable
}
history.replaceState(null, "", `/s/${data.snapshot.multisig}/positions${location.search}${location.hash}`);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App dataProvider={provider} />
  </StrictMode>,
);
