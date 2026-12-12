/**
 * Mounts the whole app on the offline data set with one case chosen by `?case=`, for the screen
 * checks. Development server only: the release build has one entry, index.html.
 *
 * cases: default, rich (two limits name the Treasurer and two approved proposals wait), loading,
 * error, authority, tight (threshold 3 of 3 voters)
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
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

function provider(): DataProvider {
  const data = createFixtureData();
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
window.history.replaceState(null, "", `/s/${MULTISIG}/members/change${window.location.search}`);
createRoot(document.getElementById("root") as HTMLElement).render(<App dataProvider={provider()} />);
