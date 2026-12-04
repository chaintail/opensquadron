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
  const real = createFixtureProvider(data);
  if (which === "loading") return { read: (_n, _p, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } as DataProvider;
  if (which === "error") return { read: async () => { throw new Error("The read failed."); } } as DataProvider;
  return real;
}

// The screen is reached by its own address; the page file only hosts the app.
window.history.replaceState(null, "", `/s/${MULTISIG}/send`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={provider()} />);
