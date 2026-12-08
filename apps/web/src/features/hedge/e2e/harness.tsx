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
import { ledgerData } from "../ledger.ts";

const data = ledgerData();
const kase = new URLSearchParams(window.location.search).get("case");
if (kase === "empty") {
  data.overview.balances = data.overview.balances.filter((b) => b.asset.symbol !== "SOL");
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
window.history.replaceState(null, "", `/s/${data.snapshot.multisig}/hedge`);

const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App dataProvider={provider} />
  </StrictMode>,
);
