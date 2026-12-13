/** Full app, local fixture data and a synthetic pair of RPC endpoints. Development only. */
import "../../../data/live/runtime.ts";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { LiveDataError } from "../../../data/live/errors.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import { VERIFIED_USDC_MINT } from "../../../data/live/tokens.ts";
import { AGENT, CONTROLLER, DIRECTOR, MULTISIG, NEW_KEY, TREASURER } from "../../members-change/tests/constants.ts";
import { accessSnapshot, SECOND } from "./accessFixture.ts";
import { createPeriodFixture, providers } from "./periodFixture.ts";

const state = new URLSearchParams(window.location.search).get("state") ?? "default";
const data = createFixtureData();
if (state === "period") {
  const { chain, request } = createPeriodFixture();
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin === location.origin) return original(input, init);
    if (url.origin === providers.rpcPrimary || url.origin === providers.rpcSecondary) return request(input, init);
    return Promise.reject(new Error("Offline test"));
  };
  data.snapshot = structuredClone(chain.snapshot);
  Object.assign(window, { periodChain: chain });
} else installSigningNetwork();
registerMobileWallet();
const payer = (window as unknown as { __sendWallet?: { testPayer?: string } }).__sendWallet?.testPayer;
if (payer) data.snapshot.members.find(m => m.key === CONTROLLER)!.key = payer;
const initial = data.snapshot.spendingLimits[0]!;
if (state === "empty") data.snapshot.spendingLimits = [];
if (state === "access") data.snapshot = accessSnapshot(data.snapshot, payer);
if (state === "rich") data.snapshot.spendingLimits = [
  { ...initial, amount: "1500000000", remaining: "825000000", mint: VERIFIED_USDC_MINT, period: "month", members: [TREASURER, DIRECTOR], destinations: [CONTROLLER] },
  { ...initial, address: NEW_KEY, vaultIndex: 1, amount: "2500000000", remaining: "1", mint: "SOL", period: "week", members: [AGENT, NEW_KEY], destinations: [] },
  { ...initial, address: "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", mint: NEW_KEY, amount: "18446744073709551615", remaining: "0", period: "oneTime", destinations: [TREASURER] },
];
if (state === "authority") data.snapshot.configAuthority = DIRECTOR;
if (state === "non-proposer") data.snapshot.members.find((m) => m.key === CONTROLLER)!.initiate = false;
const provider = createFixtureProvider(data);
const other = createFixtureProvider({ ...data, snapshot: { ...data.snapshot, multisig: SECOND } });
let fail = state === "error";
let reads = 0;
Object.assign(window, { failLimitRead: () => { fail = true; }, limitReads: () => reads });
const source: DataProvider = {
  read(name, params, context) {
    if (name === "useSquadron") {
      reads++;
      if (state === "access" && "multisig" in params && params.multisig === SECOND) return other.read(name, params, context);
      if (state === "loading") return new Promise((_, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason)));
      if (state === "rate") return Promise.reject(Object.assign(new LiveDataError("RATE_LIMITED", "Too many requests"), { retryAt: Date.now() + 90_000 }));
      if (state === "mismatch") return provider.read(name, params, context).then((value) => ({ ...value, multisig: NEW_KEY }));
      if (fail) return Promise.reject(new Error("Limit read failed."));
    }
    return provider.read(name, params, context);
  },
};

window.history.replaceState(null, "", `/s/${state === "period" ? data.snapshot.multisig : MULTISIG}/limits${window.location.search}`);
createRoot(document.getElementById("root")!).render(<App dataProvider={source} />);
