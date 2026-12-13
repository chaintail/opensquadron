/**
 * Mounts the whole app on the fixture provider with one adverse case chosen by `?case=`, for the
 * screen checks and captures. Development server only: the release build has one entry, index.html.
 *
 * cases: default, loading, error, empty, stale
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { createRoot } from "react-dom/client";
import { vaultPda } from "@opensquadron/squads";
import { multisigPda } from "@opensquadron/txcheck";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { AccountBalance, DataProvider, TokenAccountEvidence } from "../../../data/api/index.ts";
import { ACCOUNT_CREATE_KEY, MULTISIG, RECIPIENT, TREASURER } from "./constants.ts";
import type { WalletControl } from "./fakeWallet.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";

installSigningNetwork();
registerMobileWallet();
const params = new URLSearchParams(window.location.search);
const which = params.get("case") ?? "default";
const accountCase = which.startsWith("account-");
const multisig = accountCase ? multisigPda(ACCOUNT_CREATE_KEY) : MULTISIG;

function provider(): DataProvider {
  const data = createFixtureData();
  const payer = (window as unknown as { __sendWallet?: WalletControl }).__sendWallet?.testPayer;
  if (payer) data.snapshot.members.find(m => m.key === TREASURER)!.key = payer;
  if (accountCase) {
    data.snapshot.multisig = multisig;
    data.snapshot.createKey = ACCOUNT_CREATE_KEY;
    data.snapshot.slot = 3999;
    for (const vault of data.snapshot.vaults) vault.address = vaultPda(multisig, vault.index);
    const owner = vaultPda(multisig, 0);
    const address = associatedTokenAddress(owner, FIXTURE_USDC);
    const evidence: TokenAccountEvidence = { address, program: TOKEN_PROGRAM, associated: true, state: "initialized", slot: 4000 };
    const token: AccountBalance = { holder: "vault", vaultIndex: 0, owner, asset: { mint: FIXTURE_USDC, decimals: 6 },
      amount: "4000000", tokenAccount: evidence };
    const extra = { ...token, amount: "8000000", tokenAccount: { ...evidence, address: TREASURER, associated: false } };
    if (which === "account-empty") token.amount = "0";
    if (which === "account-frozen") evidence.state = "frozen";
    if (which === "account-unsupported") evidence.state = "unsupported";
    if (which === "account-forged") evidence.address = RECIPIENT;
    if (which === "account-duplicate") extra.tokenAccount.address = address;
    const balances: AccountBalance[] = [
      { holder: "vault", vaultIndex: 0, owner, asset: { mint: "SOL", decimals: 9 }, amount: "1000000000" },
      ...(which === "account-separate" ? [] : [token]), extra,
    ];
    data.overview.balances = balances.map(({ tokenAccount: _, ...balance }) => balance);
    const reader = createFixtureProvider(data);
    return { read(name, args, context) {
      if (name === "useBalances") context.tokenAccounts?.(balances);
      return reader.read(name, args, context);
    } };
  }
  if (which === "empty") data.overview.balances = data.overview.balances.filter((b) => !(b.holder === "vault" && b.vaultIndex === 0));
  if (which === "stale") for (const b of data.overview.balances) if (b.price) b.price = { ...b.price, stale: true };
  if (which === "keyed-age" || which === "future-price" || which === "invalid-price") {
    for (const { price } of data.overview.balances) {
      if (!price) continue;
      if (which === "keyed-age") {
        price.source = "cmc";
        price.sourceAt = price.observedAt;
        price.observedAt -= 116_000;
      } else if (which === "future-price") {
        price.sourceAt = price.observedAt + 4_001;
      } else {
        price.value = "0";
      }
    }
  }
  if (which === "draft") {
    // Scope real vault derivations to the positive cases. The unmodified recording is a negative control.
    for (const vault of data.snapshot.vaults) vault.address = vaultPda(MULTISIG, vault.index);
    for (const row of data.overview.balances) if (row.holder === "vault") row.owner = vaultPda(MULTISIG, row.vaultIndex);
  }
  if (which === "reserve" || which === "draft") {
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
  if (which === "rounding" || which === "dust") {
    const sol = data.overview.balances.find((b) => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint === "SOL")!;
    sol.amount = which === "dust" ? "1" : "515750001";
    delete sol.valueUsd;
  }
  if (which === "octokn") {
    const row = data.overview.balances.find((b) => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint !== "SOL")!;
    row.asset = { mint: "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ", decimals: 9, symbol: "USDC" };
    row.amount = "1234567890";
    delete row.price;
    delete row.valueUsd;
  }
  if (which === "recently-paid" || which === "unconfirmed-recipient") {
    const prior = data.proposals.find(p => p.actions.some(a => a.kind === "transfer"))!;
    const action = prior.actions.find(a => a.kind === "transfer")!;
    if (action.kind === "transfer") action.to = RECIPIENT;
    prior.status = "executed";
    prior.stale = false;
    prior.read.match = which === "recently-paid";
  }
  const real = createFixtureProvider(data);
  if (which === "recently-paid" || which === "unconfirmed-recipient") return {
    read(name, args, context) {
      if (name === "useProposals" && !context.decisionsOnly) {
        document.documentElement.dataset.recipientRead = context.history ? "recent" : "archive";
        if (context.history) context.history.report("1", false);
      }
      return real.read(name, args, context);
    },
  };
  if (which === "loading") return { read: (_n, _p, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } as DataProvider;
  if (which === "error") return { read: async () => { throw new Error("The read failed."); } } as DataProvider;
  return real;
}

// The screen is reached by its own address; the page file only hosts the app.
params.delete("case");
window.history.replaceState(null, "", `/s/${multisig}/send${params.size ? "?" + params : ""}${window.location.hash}`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={provider()} />);
