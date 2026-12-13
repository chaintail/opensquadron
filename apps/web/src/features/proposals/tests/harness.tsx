/**
 * Browser test entry: the whole app with an edited copy of the fixture data set, chosen by the
 * `scenario` search parameter, opened at the app path in `at`. Served only by the Vite dev server
 * for the Playwright spec; it is not part of a build.
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { DataProvider } from "../../../data/api/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { KEYS, OBSERVED_AT } from "./support.ts";
import type { Scenario } from "./support.ts";
import { batchProvider } from "./batchFixture.ts";
import type { BatchSteering } from "./batchFixture.ts";
import { nestedProvider, type NestedFixture } from "./nestedFixture.ts";
import { historyProvider } from "./historyFixture.ts";
import type { HistorySteering } from "./historyFixture.ts";
import { configRecords } from "./recordFixture.ts";

function proposal(data: FixtureData, index: string) {
  const p = data.proposals.find((x) => x.index === index);
  if (!p) throw new Error(`no proposal ${index}`);
  return p;
}

type HarnessScenario = Scenario | "flaggedKnown" | "unknownApproved";

function edit(scenario: HarnessScenario): FixtureData {
  const data = createFixtureData();
  switch (scenario) {
    case "twoOrders":
    case "closedOrder": {
      const p = proposal(data, "6");
      const order = p.actions.find(a => a.kind === "perp.close");
      if (order?.kind !== "perp.close") throw new Error("Missing order");
      const asset = { mint: FIXTURE_USDC, symbol: "SOL", decimals: 6 };
      p.actions = [
        { ...order, kind: "perp.open", sizeUsd: "14.97", collateral: { asset, amount: "5" } },
        { ...order, kind: "perp.open", market: "BTC", side: "long", sizeUsd: "17.123456", limitPrice: "100000.125",
          account: data.positions[1]!.account, collateral: { asset, amount: "7.000001" } },
      ];
      if (scenario === "closedOrder") p.status = "cancelled";
      break;
    }
    case "lateReading":
      data.markets[0]!.mark.observedAt = OBSERVED_AT + 120_000;
      break;
    case "repeatedLeg":
      data.positions.unshift({ ...data.positions[0]!, liquidationPrice: "99999" });
      break;
    case "records":
      return configRecords(data);
    case "payments":
    case "paymentRepeat":
    case "paymentMixed": {
      const p = proposal(data, "6");
      const source = data.snapshot.vaults[0]!.address;
      const token = { mint: FIXTURE_USDC, decimals: 6, symbol: "Arbitrary" };
      const sol = { mint: "SOL", decimals: 9, symbol: "SOL" };
      p.actions = [
        { kind: "token.account.create", detail: "Create a destination token account" },
        { kind: "transfer", amount: "100", asset: token, from: source, to: KEYS.director },
        { kind: "transfer", amount: "0.000001", asset: scenario === "paymentMixed" ? sol : token,
          from: source, to: scenario === "paymentRepeat" ? KEYS.director : KEYS.treasurer },
      ];
      break;
    }
    case "search":
      proposal(data, "5").memo = "Market maker reserve";
      break;
    case "cancelVote":
      proposal(data, "5").cancelled = [KEYS.controller];
      break;
    case "staleApproved":
      proposal(data, "5").stale = true;
      proposal(data, "5").cancelled = [KEYS.treasurer];
      break;
    case "missingUnlock":
      delete proposal(data, "5").executableAt;
      break;
    case "needs4": {
      const eight = proposal(data, "8");
      eight.status = "active";
      const nine = structuredClone(proposal(data, "6"));
      nine.index = "9";
      nine.statusAt = OBSERVED_AT - 90_000;
      data.proposals.push(nine);
      const two = structuredClone(proposal(data, "2"));
      two.index = "10";
      two.status = "active";
      two.approved = [KEYS.treasurer];
      two.cancelled = [];
      two.statusAt = OBSERVED_AT - 30_000;
      data.proposals.push(two);
      break;
    }
    case "needsEmpty":
      proposal(data, "6").approved.push(KEYS.controller);
      proposal(data, "7").rejected.push(KEYS.controller);
      break;
    case "mismatch":
      proposal(data, "6").read.match = false;
      break;
    case "ready": {
      const five = proposal(data, "5");
      five.executableAt = OBSERVED_AT - 1000;
      five.statusAt = five.executableAt - data.snapshot.timeLockSec * 1000;
      five.executeCheck = { scope: "execute", verdict: "confirmed", unitsConsumed: 187340, diffs: [] };
      break;
    }
    case "execFailed": {
      const five = proposal(data, "5");
      five.executableAt = OBSERVED_AT - 1000;
      five.statusAt = five.executableAt - data.snapshot.timeLockSec * 1000;
      five.executeCheck = { scope: "execute", verdict: "contradicted", reason: "insufficientFunds", error: "Transfer: insufficient lamports", diffs: [] };
      break;
    }
    case "repropose": {
      const five = proposal(data, "5");
      five.executableAt = OBSERVED_AT - 1000;
      five.statusAt = five.executableAt - data.snapshot.timeLockSec * 1000;
      five.executeCheck = { scope: "execute", verdict: "unconfirmed", reason: "priceBandPassed", diffs: [] };
      break;
    }
    case "keeperWait":
      data.settlements["4"] = { state: "pending", request: "71v3qNeNuEEUp6iAebbKLxrQAdDdgsKjYyEdHVbgDeNM", expiresAt: OBSERVED_AT + 45_000 };
      break;
    case "approveExecute": {
      data.snapshot.timeLockSec = 0;
      // Keep this branch inside the price tolerance. The default order exceeds it.
      const order = proposal(data, "6").actions.find(a => a.kind === "perp.close");
      if (order?.kind !== "perp.close") throw new Error("Missing closing order fixture");
      data.markets = data.markets.map(m => m.venue === order.venue && m.symbol === order.market.replace(/-PERP$/, "")
        ? { ...m, mark: { ...m.mark, value: order.limitPrice } } : m);
      break;
    }
    case "staleStrip":
      proposal(data, "6").stale = true;
      break;
    case "flaggedKnown": {
      const seven = proposal(data, "7");
      seven.actions = seven.actions.filter((a) => a.kind !== "unknown");
      seven.flags = seven.flags.filter((f) => f.code !== "UNKNOWN_PROGRAM");
      break;
    }
    case "unknownApproved": {
      const five = proposal(data, "5");
      five.executableAt = OBSERVED_AT - 1000;
      five.statusAt = five.executableAt - data.snapshot.timeLockSec * 1000;
      five.executeCheck = { scope: "execute", verdict: "confirmed", unitsConsumed: 187340, diffs: [] };
      five.flags = [...five.flags, { code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: {} }];
      break;
    }
    default:
      break;
  }
  return data;
}

function provider(scenario: HarnessScenario): DataProvider {
  if (scenario === "nested") return nestedProvider((window as unknown as { nestedFixture: NestedFixture }).nestedFixture);
  if (scenario === "batch") return batchProvider((window as unknown as { batchFixture: BatchSteering }).batchFixture);
  if (scenario === "paged") return historyProvider((window as unknown as { historyFixture: HistorySteering }).historyFixture);
  const inner = createFixtureProvider(edit(scenario));
  if (scenario === "accessibility") {
    const control = (window as unknown as { reads: { name: "useProposal" | "useProposals"; state: "hold" | "fail" | "ready" } }).reads;
    return { read: async (name, params, ctx) => {
      if (control.name === name) {
        if (control.state === "hold") await new Promise<void>((resolve, reject) => {
          const release = () => { ctx.signal.removeEventListener("abort", cancel); resolve(); };
          const cancel = () => { window.removeEventListener("resume-proposal", release); reject(ctx.signal.reason); };
          ctx.signal.addEventListener("abort", cancel, { once: true });
          window.addEventListener("resume-proposal", release, { once: true });
        });
        if (control.state === "fail") throw new Error("The fixture read failed");
      }
      return inner.read(name, params, ctx);
    } };
  }
  if (scenario === "loading") return { read: () => new Promise(() => undefined) };
  if (scenario === "error") {
    return {
      read: (name, params, ctx) =>
        name === "useProposals" || name === "useProposal" ? Promise.reject(new Error("Both endpoints refused the read")) : inner.read(name, params, ctx),
    };
  }
  if (scenario === "cachedDetail") {
    // Strict Mode can cancel the first observer. Simulate an outage only after
    // Playwright confirms the successful result reached the detail screen.
    let offline = false;
    window.addEventListener("inbox-offline", () => { offline = true; }, { once: true });
    return {
      read: (name, params, ctx) =>
        name === "useProposal" && offline ? Promise.reject(new Error("Read unavailable")) : inner.read(name, params, ctx),
    };
  }
  if (scenario === "stale") {
    let served = false;
    return {
      read: (name, params, ctx) => {
        if (name !== "useProposals") return inner.read(name, params, ctx);
        if (served) return Promise.reject(new Error("Both endpoints refused the read"));
        served = true;
        return inner.read(name, params, ctx);
      },
    };
  }
  return inner;
}

const q = new URLSearchParams(window.location.search);
const scenario = (q.get("scenario") ?? "default") as HarnessScenario;
window.history.replaceState(null, "", q.get("at") ?? "/");
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App dataProvider={provider(scenario)} />
  </StrictMode>,
);
