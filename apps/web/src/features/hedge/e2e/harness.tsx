/**
 * Offline page for the planner's Playwright checks and renders: the whole app on the ledger's
 * data set (../ledger.ts). Served only by the Vite dev server; `vite build` builds index.html alone,
 * so this page is never part of a release.
 *
 * `?case=` picks a data case for a state render: `empty` (no SOL in the vaults), `stale` (the venue's
 * oracle price is stale, so Jupiter returns no quote), `error` (the squadron read fails), `loading`
 * (no read answers), `venue-down` (one venue's market read failed, so only the other venues' markets
 * arrive, and the vault also holds an unlisted token without a price: the rehearsal squadron of FIX-S20),
 * `phoenix-ready` (vault 0 is a Phoenix trader and Phoenix is tradable), `phoenix-setup` (Phoenix is
 * registered but vault 0 has no trader account yet).
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureProvider } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { quote as phoenixQuote } from "@opensquadron/venue-phoenix";
import type { Rpc } from "@opensquadron/contracts";
import { verifiedRpc } from "../../../data/live/verified.ts";
import { selectFixtureEngine } from "../engine/dev.ts";
import { createFixtureEngine } from "../engine/fixture.ts";
import { previewFunding } from "../engine/funding.ts";
import { ledgerData } from "../ledger.ts";

const data = ledgerData();
const params = new URLSearchParams(location.search);
const kase = params.get("case");
// The old capture test pins its clock to the ledger. Other tests start with current readings.
const observed = params.has("pinClock") ? data.overview.observedAt : Date.now();
const holdings = (window as unknown as { __s20Holdings?: Pick<typeof data.overview, "balances"> &
  Pick<typeof data.snapshot, "vaults"> & { age?: number } }).__s20Holdings;
data.overview.observedAt = observed - (holdings?.age ?? 0);
if (holdings) {
  data.snapshot.vaults = holdings.vaults;
  data.overview.snapshot = data.snapshot;
  data.overview.balances = holdings.balances;
}
for (const r of [data.prices.SOL!, ...data.markets.flatMap(m => [m.mark, m.carryAprPct])]) {
  r.observedAt = observed;
  r.sourceAt = observed;
}
if (kase === "old-source") data.prices.SOL!.sourceAt = observed - 60_001;
if (kase === "future-market") data.markets[0]!.mark.sourceAt = observed + 60_000;
if (kase === "old-carry") data.markets[0]!.carryAprPct.observedAt = observed - 60_001;
const member = (window as unknown as { __s20Member?: { address: string; replace: string } }).__s20Member;
if (member) {
  for (const row of data.snapshot.members) if (row.key === member.replace) row.key = member.address;
  data.overview.snapshot = data.snapshot;
}
localStorage.setItem(STORAGE_KEY, JSON.stringify({
  version: 1, network: "mainnet-beta", serverUrl: params.has("hosted") ? location.origin : "", theme: params.get("theme") ?? "day",
}));
installSigningNetwork();
if (kase === "stale-balance") data.overview.balances[0]!.amount = "2000000000";
if (kase === "empty") {
  for (const row of data.overview.balances) if (row.asset.mint === "SOL") row.amount = "0";
  data.overview.exposure = [];
}
if (kase === "stale") {
  data.markets = data.markets.map((m) => (m.venue === "jupiter" ? { ...m, mark: { ...m.mark, stale: true } } : m));
}
if (kase === "venue-down") {
  data.markets = data.markets.filter((m) => m.venue !== "percolator");
  const vault = data.snapshot.vaults[0]!.address;
  data.overview.balances = [
    ...data.overview.balances,
    { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML", decimals: 9 }, amount: "10366566968542" },
  ];
}
if (kase === "phoenix-ready") {
  data.venueStatus.phoenix = { ...data.venueStatus.phoenix, ok: true, tradable: true, closePath: true, onboarded: true, reasons: [] };
}
if (kase === "phoenix-setup") {
  data.venueStatus.phoenix = {
    ...data.venueStatus.phoenix, ok: true, tradable: false, closePath: true, onboarded: false,
    reasons: ["Vault Phoenix trader account is not onboarded", "Vault onboarding is required"],
  };
}
const control = window as unknown as {
  __s20PhoenixRead?: Rpc["readVerified"];
  __s20PhoenixMark?: string;
  __s20Pending?: string;
  __s20Resume?: string;
  __s20Lookups?: number;
};
if (control.__s20PhoenixRead && control.__s20PhoenixMark) {
  // makeChainCtx defaults to 50 USDC in the associated account.
  data.overview.balances[1]!.amount = "50000000";
  data.prices.SOL!.value = control.__s20PhoenixMark;
  data.markets.find(m => m.venue === "phoenix")!.mark.value = control.__s20PhoenixMark;
  data.venueStatus.phoenix = { ...data.venueStatus.phoenix, ok: true, tradable: true, closePath: true, onboarded: true, reasons: [] };
  selectFixtureEngine(snapshot => {
    const local = createFixtureEngine(snapshot);
    const primary = local.rpc();
    const rpc: Rpc = {
      ...primary,
      readVerified(keys, options) {
        return keys.includes(snapshot.multisig) || keys.includes(snapshot.vaults[0]!.address) ?
          primary.readVerified(keys, options) : control.__s20PhoenixRead!(keys, options);
      },
    };
    return {
      ...local, rpc: () => rpc,
      registration: vault => previewFunding(rpc, vault),
      quote: (request, market) => market.venue === "phoenix" ?
        phoenixQuote({ rpc: verifiedRpc(rpc, new AbortController().signal), now: Date.now() }, request) : local.quote(request, market),
    };
  });
} else if (kase === "pending" || kase === "resume") {
  selectFixtureEngine(snapshot => {
    const local = createFixtureEngine(snapshot);
    const primary = local.rpc();
    const rpc: Rpc = {
      ...primary,
      send: async (wire, opts) => {
        const signature = await primary.send(wire, opts);
        control.__s20Pending = signature;
        return signature;
      },
      getSignatureStatuses: async signatures => {
        control.__s20Lookups = (control.__s20Lookups ?? 0) + 1;
        return signatures.map(signature => signature === control.__s20Resume || control.__s20Resume === "sent" ?
          { signature, slot: snapshot.slot, confirmationStatus: "confirmed", err: null } : null);
      },
    };
    return { ...local, rpc: () => rpc, confirmPollMs: 10 };
  });
}
const base = createFixtureProvider(data);
const provider: DataProvider = {
  read(name, params, ctx) {
    if (kase === "loading") return new Promise(() => {});
    if (kase === "error" && name === "useOverview") return Promise.reject(new Error("The squadron could not be read"));
    if (kase === "venue-down" && name === "useVenueMarkets" && (params as { venue?: string }).venue === "percolator") {
      return Promise.reject(new Error("Missing or mismatched account"));
    }
    return base.read(name, params, ctx);
  },
};

// The router reads the address bar: open the planner of the ledger's squadron.
window.history.replaceState(null, "", `/s/${data.snapshot.multisig}/hedge${window.location.hash}`);

const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App dataProvider={provider} />
  </StrictMode>,
);
