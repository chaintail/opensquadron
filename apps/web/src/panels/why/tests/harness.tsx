/**
 * Browser test entry: the whole app on the fixture data set with a reader of agent runs mounted, the
 * run edited by the `scenario` search parameter, opened at the app path in `at`. Served only by the
 * Vite dev server for the Playwright spec; it is not part of a build.
 */
import "../../../data/live/runtime.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import runJson from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { App } from "../../../app/App.tsx";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { AgentRunReaderProvider } from "../data.ts";
import type { AgentRunReader } from "../data.ts";
import { SWAP_PROPOSAL } from "./support.ts";
import type { Scenario } from "./support.ts";

const LONG_REASON =
  "singleAsset:JUP is 18%, above the 10% limit. Selling 52,000 JUP for USDC in 3 tranches keeps each sale inside the 1.00% pool impact limit and brings the share to 9.8% once the third tranche settles. The first tranche is proposed now; the next two follow after the time lock.";

function swapRun(base: AgentRunRecord): AgentRunRecord {
  const run = structuredClone(base);
  run.runId = "run-swap";
  run.proposal!.index = SWAP_PROPOSAL;
  run.evaluations = [
    { rule: "singleAsset:JUP", state: "breach", current: "18", limit: "10", onChain: false },
    { rule: "poolImpact:JUP", state: "pass", current: "98", limit: "100", onChain: false },
    ...run.evaluations.filter((e) => e.onChain),
  ];
  const first = run.options[0]!;
  first.id = "sell-jup-3";
  first.summary = "Sell 52,000 JUP for USDC in 3 tranches";
  first.effect = { "singleAsset:JUP": "9.8", poolImpactBps: "98", trancheUsd: "7820" };
  run.options = [first];
  run.chosen = { id: "sell-jup-3", by: "model", model: "gpt-4.1", reason: "Selling in 3 tranches keeps every sale inside the pool impact limit." };
  run.inputs.push({ value: "812400", source: "coingecko", observedAt: base.at - 2000, sourceAt: base.at - 42000, stale: false, name: "pool.JUP-USDC.reserveUsd", endpoint: "/onchain/networks/solana/pools" });
  return run;
}

function runsFor(scenario: Scenario): Record<string, AgentRunRecord> {
  const base = structuredClone(AgentRunRecordSchema.parse(runJson));
  const swap = swapRun(base);
  if (scenario === "longReason") base.chosen!.reason = LONG_REASON;
  if (scenario === "stale") for (const r of base.inputs) if (r.source === "coingecko") r.stale = true;
  if (scenario === "empty") {
    base.evaluations = [];
    base.options = [];
    delete base.chosen;
  }
  return { [base.runId]: base, "run-swap": swap };
}

function dataFor(scenario: Scenario) {
  const data = createFixtureData();
  if (scenario === "swap") {
    const p = data.proposals.find((x) => x.index === SWAP_PROPOSAL);
    if (p) {
      p.memo = "agent:run-swap";
      p.creator = data.snapshot.members.find(member => member.kind === "agent")!.key;
    }
  }
  return data;
}

function readerFor(scenario: Scenario): AgentRunReader {
  const runs = runsFor(scenario);
  return async ({ runId }) => {
    if (scenario === "loading") return new Promise<AgentRunRecord>(() => undefined);
    // The error scenario refuses every read until a check sets `window.runsReadable`.
    if (scenario === "error" && !(window as unknown as { runsReadable?: boolean }).runsReadable) throw new Error("Both endpoints refused the read");
    const run = runs[runId];
    if (!run) throw new Error("Run not found");
    return structuredClone(run);
  };
}

const q = new URLSearchParams(window.location.search);
const scenario = (q.get("scenario") ?? "default") as Scenario;
window.history.replaceState(null, "", q.get("at") ?? "/");
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <AgentRunReaderProvider reader={readerFor(scenario)}>
      <App dataProvider={createFixtureProvider(dataFor(scenario))} />
    </AgentRunReaderProvider>
  </StrictMode>,
);
