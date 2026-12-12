import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { createRoot } from "react-dom/client";
import { vaultPda } from "@opensquadron/txcheck";
import { App } from "../../../app/App.tsx";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import { setPolicyClient } from "../../policy/client.ts";
import { ENDPOINTS, fixture } from "./fixture.ts";

const params = new URLSearchParams(location.search);
const kind = params.get("case");
const creator = (window as unknown as { __sendWallet?: { testPayer?: string } }).__sendWallet?.testPayer;
const site = kind === "site" || kind === "site-shared";
const f = fixture(kind === "site-shared", creator);
if (kind === "disallow") f.state.noDex = true;
if (kind === "mismatch") f.state.disagree = true;
if (kind === "fail") f.state.fail = true;
if (kind === "stale") f.state.stale = true;
globalThis.fetch = f.fetch;
Object.assign(window, { swapFixture: f.state });
localStorage.setItem(STORAGE_KEY, JSON.stringify({
  network: "mainnet-beta", version: 1, serverUrl: "", rpcPrimary: ENDPOINTS[0], rpcSecondary: ENDPOINTS[1],
  theme: params.get("theme") ?? "day",
}));
setPolicyClient({ read: async () => null, write: async () => { throw new Error("read only"); }, agentReads: async () => null });
const data = createFixtureData();
data.snapshot.multisig = f.multisig;
for (const vault of data.snapshot.vaults) vault.address = vaultPda(f.multisig, vault.index);
if (site && creator) data.snapshot.members = [{ key: creator, initiate: true, vote: true, execute: true, kind: "human" }];
data.snapshot.threshold = 1;
data.snapshot.timeLockSec = 60;
for (const row of data.overview.balances) if (row.holder === "vault") row.owner = vaultPda(f.multisig, row.vaultIndex);
if (kind === "old-balance") {
  data.overview.balances.find(row => row.holder === "vault" && row.vaultIndex === 0 && row.asset.mint === FIXTURE_USDC)!.amount = "12230000001";
}
data.prices.SOL!.value = kind === "stop" ? "55" : "57.88";
for (const r of Object.values(data.prices)) {
  r.sourceAt = Date.now();
  r.observedAt = Date.now();
}
for (const pool of data.pools[FIXTURE_USDC]!) pool.observedAt = Date.now();
const query = params.get("selection") ?? `from=${FIXTURE_USDC}&to=SOL`;
window.history.replaceState(null, "", site ? `/s/${f.multisig}/apps` : `/s/${f.multisig}/swap` +
  (location.hash ? (params.has("selection") ? "?" + query : "") + location.hash : "?" + query));
createRoot(document.getElementById("root")!).render(<App dataProvider={createFixtureProvider(data)} />);
