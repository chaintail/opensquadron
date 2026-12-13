import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { createRoot } from "react-dom/client";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { App } from "../../../app/App.tsx";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { AccountBalance, DataProvider } from "../../../data/api/index.ts";
import { vaultKey } from "../../../data/live/vaults.ts";
import { setPolicyClient } from "../../policy/client.ts";
import { ENDPOINTS, fixture, SLOT } from "./fixture.ts";

const params = new URLSearchParams(location.search);
const kind = params.get("case");
const creator = (window as unknown as { __sendWallet?: { testPayer?: string } }).__sendWallet?.testPayer;
const site = kind === "site" || kind === "site-shared";
const split = kind?.startsWith("account-");
const f = fixture(kind === "site-shared", creator, false, undefined, split ? 4_000_000n : undefined);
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
const balances: AccountBalance[] = data.overview.balances.filter(row => row.holder === "vault").map(row => {
  const owner = vaultPda(f.multisig, row.vaultIndex);
  if (row.asset.mint === "SOL") return { ...row, owner };
  return { ...row, owner, tokenAccount: {
    address: associatedTokenAddress(owner, row.asset.mint), program: TOKEN_PROGRAM, associated: true,
    state: "initialized", slot: SLOT,
  } };
});
const primary = balances.find(row => row.vaultIndex === 0 && row.asset.mint === FIXTURE_USDC)!;
if (kind === "old-balance") primary.amount = "12230000001";
if (split) {
  primary.amount = kind === "account-empty" ? "0" : "4000000";
  const extra: AccountBalance = { ...primary, amount: "8000000",
    tokenAccount: { ...primary.tokenAccount!, address: f.multisig, associated: false } };
  balances.unshift(extra); // The larger row comes first.
  if (kind === "account-frozen") primary.tokenAccount!.state = "frozen";
  if (kind === "account-unsupported") primary.tokenAccount!.state = "unsupported";
  if (kind === "account-separate") balances.splice(balances.indexOf(primary), 1);
  if (kind === "account-forged") primary.tokenAccount!.address = f.destination;
  if (kind === "account-duplicate") extra.tokenAccount!.address = f.source;
  if (kind === "account-owner") primary.owner = f.multisig;
}
Object.assign(window, {
  changeFunding(amount: string, notify = true) {
    primary.amount = amount;
    if (!notify) return;
    window.dispatchEvent(new StorageEvent("storage", { storageArea: localStorage,
      key: vaultKey({ network: "mainnet-beta", multisig: f.multisig }) }));
  },
});
data.prices.SOL!.value = kind === "stop" ? "55" : "57.88";
for (const r of Object.values(data.prices)) {
  r.sourceAt = Date.now();
  r.observedAt = Date.now();
}
for (const pool of data.pools[FIXTURE_USDC]!) pool.observedAt = Date.now();
const query = params.get("selection") ?? (kind === "account-pinned"
  ? `vault=0&from=${FIXTURE_USDC}&source=${f.source}&network=mainnet-beta` : `from=${FIXTURE_USDC}&to=SOL`);
window.history.replaceState(null, "", site ? `/s/${f.multisig}/apps` : `/s/${f.multisig}/swap` +
  (location.hash ? (params.has("selection") ? "?" + query : "") + location.hash : "?" + query));
const provider: DataProvider = {
  read(hook, p, ctx) {
    if (hook === "useBalances" && kind !== "account-no-proof") {
      const vault = "vaultIndex" in p ? p.vaultIndex : undefined;
      ctx.tokenAccounts?.(balances.filter(b => vault === undefined || b.vaultIndex === vault));
    }
    data.overview.balances = balances.map(({ tokenAccount: _, ...balance }) => balance);
    return createFixtureProvider(data).read(hook, p, ctx);
  },
};
createRoot(document.getElementById("root")!).render(<App dataProvider={provider} />);
