/**
 * Mounts the whole app on the fixture provider with one adverse case chosen by `?case=`, for the
 * screen checks and captures. Development server only: the release build has one entry, index.html.
 *
 * cases: default, loading, error, empty, stale
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { MULTISIG } from "./constants.ts";

registerMobileWallet();
const params = new URLSearchParams(window.location.search);
const which = params.get("case") ?? "default";

function provider(): DataProvider {
  const data = createFixtureData();
  if (which === "empty") data.overview.balances = data.overview.balances.filter((b) => !(b.holder === "vault" && b.vaultIndex === 0));
  if (which === "stale") for (const b of data.overview.balances) if (b.price) b.price = { ...b.price, stale: true };
  if (which === "reserve") {
    const owner = data.snapshot.vaults.find(v => v.index === 1)!.address;
    data.overview.balances.push({ holder: "vault", vaultIndex: 1, owner, asset: { mint: "SOL", decimals: 9 }, amount: "100000000" });
  }
  if (which === "multiple") {
    const row = data.overview.balances.find(b => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint !== "SOL")!;
    data.overview.balances.push({ ...row, amount: "1" });
  }
  if (which === "whole") {
    const row = data.overview.balances.find(b => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint !== "SOL")!;
    row.asset = { mint: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", decimals: 0, symbol: "USDC" };
    row.amount = "100";
  }
  const real = createFixtureProvider(data);
  if (which === "loading") return { read: (_n, _p, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } as DataProvider;
  if (which === "error") return { read: async () => { throw new Error("The read failed."); } } as DataProvider;
  return real;
}

// The screen is reached by its own address; the page file only hosts the app.
params.delete("case");
window.history.replaceState(null, "", `/s/${MULTISIG}/send?${params}`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={provider()} />);
