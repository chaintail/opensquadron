/**
 * Mounts the whole app on the offline data set with one case chosen by `?case=`, for the screen
 * checks. Development server only: the release build has one entry, index.html.
 *
 * cases: default, rich (two limits name the Treasurer and two approved proposals wait), loading,
 * error, authority, tight (threshold 3 of 3 voters)
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { multisigPda, proposalPda, transactionPda, vaultPda } from "@opensquadron/txcheck";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { CONTROLLER, DIRECTOR, MULTISIG, TREASURER } from "./constants.ts";

installSigningNetwork();
registerMobileWallet();
const which = new URLSearchParams(window.location.search).get("case") ?? "default";

const data = createFixtureData();
// Only signing cases replace the controller. All ordinary read cases keep their recording.
const payer = (window as unknown as { __sendWallet?: { testPayer?: string } }).__sendWallet?.testPayer;
if (payer) data.snapshot.members.find(m => m.key === CONTROLLER)!.key = payer;
const timing = which.startsWith("timing");
const multisig = timing ? multisigPda(data.snapshot.createKey) : MULTISIG;

function provider(): DataProvider {
  if (timing) {
    // Match the signing bank's derived address. Its empty transaction history differs from the
    // read fixture once connected, so the combined read must explicitly report partial coverage.
    data.snapshot.multisig = multisig;
    data.snapshot.staleTransactionIndex = "5";
    for (const v of data.snapshot.vaults) v.address = vaultPda(multisig, v.index);
    for (const p of data.proposals) {
      p.multisig = multisig;
      p.stale = BigInt(p.index) <= 5n;
      p.pdas = { transaction: transactionPda(multisig, BigInt(p.index)), proposal: proposalPda(multisig, BigInt(p.index)) };
      p.read.accounts[0]!.address = multisig;
      p.read.accounts[1]!.address = p.pdas.proposal;
      p.read.accounts[2]!.address = p.pdas.transaction;
      if (p.index === "5" || (which === "timing-more" && BigInt(p.index) > 5n)) {
        p.status = "approved";
        p.statusAt = 1_796_385_360_000 + 1000 * (Number(p.index) - 5);
        p.executableAt = p.statusAt + 600_000;
        p.approved = [TREASURER, CONTROLLER];
        p.cancelled = [CONTROLLER];
      }
    }
    const approved = data.proposals.find(p => p.index === "5")!;
    if (which === "timing-inconsistent") approved.executableAt = approved.statusAt;
    if (which === "timing-disagree") approved.read.match = false;
  }
  if (which === "rich") {
    const first = data.snapshot.spendingLimits[0]!;
    data.snapshot.spendingLimits = [
      first,
      { ...first, address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", mint: "SOL", amount: "2500000000", remaining: "2500000000", period: "week", members: [TREASURER, DIRECTOR], destinations: [] },
      { ...first, address: "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", mint: "SOL", amount: "1000000000", remaining: "1000000000", period: "day", members: [DIRECTOR], destinations: [] },
    ];
    const waiting = data.proposals.find((p) => p.index === "6")!;
    waiting.status = "approved";
    waiting.approved = [TREASURER, CONTROLLER];
  }
  if (which === "tight") data.snapshot.threshold = 3;
  if (which === "authority") data.snapshot.configAuthority = DIRECTOR;
  const real = createFixtureProvider(data);
  if (which === "loading") return { read: (_n, _p, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } as DataProvider;
  if (which === "error") return { read: async () => { throw new Error("The read failed."); } } as DataProvider;
  if (which === "partial") return {
    read(name, params, context) {
      if (name === "useProposals") return Promise.reject(new Error("Proposals unavailable"));
      return real.read(name, params, context);
    },
  };
  return real;
}

// The screen is reached by its own address; the page file only hosts the app.
window.history.replaceState(null, "", `/s/${multisig}/members/change${window.location.search}`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={provider()} />);
