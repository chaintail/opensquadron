import { test } from "node:test";
import assert from "node:assert/strict";
import type { PolicyEvaluation, PolicyRuleId } from "@opensquadron/contracts/agentic";
import { POLICY_RULE_IDS, PolicyEvaluationSchema } from "@opensquadron/contracts/agentic";
import runFixture from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { breaches, evaluate, evaluateOnChain, groupByTag } from "../src/index.ts";
import type { PolicyInputs } from "../src/index.ts";
import { fixtureSnapshot, inputs, policy, risk } from "./helpers.ts";

const AGENT = fixtureSnapshot.members.find((m) => m.kind === "agent")!.key;
const LIMIT = fixtureSnapshot.spendingLimits[0]!.address;

type Row = { name: string; policy?: Parameters<typeof policy>[0]; inputs?: Partial<PolicyInputs>; expect: Omit<PolicyEvaluation, "onChain">[] };

/** One table per rule id. `expect` lists every evaluation of that rule, in order. */
const TABLES: Record<PolicyRuleId, Row[]> = {
  runway: [
    { name: "above the floor", expect: [{ rule: "runway", state: "pass", current: "3.5", limit: "3" }] },
    { name: "exactly at the floor", inputs: { risk: risk({ liquidReservesUsd: "3600" }) }, expect: [{ rule: "runway", state: "pass", current: "3", limit: "3" }] },
    { name: "one cent short shows below the floor", inputs: { risk: risk({ liquidReservesUsd: "3599.99" }) }, expect: [{ rule: "runway", state: "breach", current: "2.99", limit: "3" }] },
    { name: "spend from the policy, not the treasury", policy: { monthlySpendUsd: "2100" }, expect: [{ rule: "runway", state: "breach", current: "2", limit: "3" }] },
    { name: "no spend: no runway rule", policy: { monthlySpendUsd: "0" }, expect: [] },
  ],
  singleAsset: [
    { name: "under the cap, stables left out", expect: [{ rule: "singleAsset:JUP", state: "pass", current: "14.59", limit: "40" }] },
    { name: "over the cap", policy: { maxSingleAssetPct: 10 }, expect: [{ rule: "singleAsset:JUP", state: "breach", current: "14.59", limit: "10" }] },
    { name: "at the cap", inputs: { risk: risk({ concentration: [{ asset: "JUP", sharePct: "40.00" }] }) }, expect: [{ rule: "singleAsset:JUP", state: "pass", current: "40", limit: "40" }] },
    { name: "stable list given by the caller", inputs: { stableAssets: [] }, expect: [{ rule: "singleAsset:USDC", state: "breach", current: "67.9", limit: "40" }, { rule: "singleAsset:JUP", state: "pass", current: "14.59", limit: "40" }] },
  ],
  executionDiscount: [
    { name: "no reading: no rule", expect: [] },
    { name: "under", inputs: { executionDiscountBps: "99.5" }, expect: [{ rule: "executionDiscount", state: "pass", current: "99.5", limit: "100" }] },
    { name: "over", inputs: { executionDiscountBps: "100.01" }, expect: [{ rule: "executionDiscount", state: "breach", current: "100.01", limit: "100" }] },
  ],
  providerSpread: [
    { name: "no reading: no rule", expect: [] },
    { name: "at the cap", inputs: { providerSpreadBps: "150" }, expect: [{ rule: "providerSpread", state: "pass", current: "150", limit: "150" }] },
    { name: "over", inputs: { providerSpreadBps: "151" }, expect: [{ rule: "providerSpread", state: "breach", current: "151", limit: "150" }] },
  ],
  poolImpact: [
    { name: "no planned trade: no rule", expect: [] },
    {
      name: "per asset",
      inputs: { poolImpactBps: [{ asset: "JUP", bps: "312.5" }, { asset: "SOL", bps: "4" }] },
      expect: [{ rule: "poolImpact:JUP", state: "breach", current: "312.5", limit: "200" }, { rule: "poolImpact:SOL", state: "pass", current: "4", limit: "200" }],
    },
  ],
  hedgeBand: [
    {
      name: "SOL above the band, BTC with no exposure",
      expect: [{ rule: "hedgeBand:SOL", state: "breach", current: "71.4", limit: "50" }, { rule: "hedgeBand:BTC", state: "pass", current: "0", limit: "0" }],
    },
    {
      name: "below the band",
      inputs: { risk: risk({ exposure: [{ asset: "SOL", spotUsd: "691", perpUsd: "-100", netUsd: "591", grossUsd: "791", navSharePct: "9" }] }) },
      expect: [{ rule: "hedgeBand:SOL", state: "breach", current: "14.47", limit: "25" }, { rule: "hedgeBand:BTC", state: "pass", current: "0", limit: "0" }],
    },
    {
      name: "inside, nearer the upper bound",
      inputs: { risk: risk({ exposure: [{ asset: "SOL", spotUsd: "1000", perpUsd: "-400", netUsd: "600", grossUsd: "1400", navSharePct: "9" }] }) },
      expect: [{ rule: "hedgeBand:SOL", state: "pass", current: "40", limit: "50" }, { rule: "hedgeBand:BTC", state: "pass", current: "0", limit: "0" }],
    },
    {
      name: "a hair above the band still shows above it",
      inputs: { risk: risk({ exposure: [{ asset: "SOL", spotUsd: "1000", perpUsd: "-500.00001", netUsd: "499.99999", grossUsd: "1500.00001", navSharePct: "9" }] }) },
      expect: [{ rule: "hedgeBand:SOL", state: "breach", current: "50.01", limit: "50" }, { rule: "hedgeBand:BTC", state: "pass", current: "0", limit: "0" }],
    },
    {
      name: "a long perp is a negative hedge",
      inputs: { risk: risk({ exposure: [{ asset: "SOL", spotUsd: "1000", perpUsd: "200", netUsd: "1200", grossUsd: "1200", navSharePct: "9" }] }) },
      expect: [{ rule: "hedgeBand:SOL", state: "breach", current: "-20", limit: "25" }, { rule: "hedgeBand:BTC", state: "pass", current: "0", limit: "0" }],
    },
    {
      name: "a perp with no spot is left to leverage",
      policy: { hedgeBandPct: [{ symbol: "SOL", min: 25, max: 50 }] },
      inputs: { risk: risk({ exposure: [{ asset: "SOL", spotUsd: "0", perpUsd: "-300", netUsd: "-300", grossUsd: "300", navSharePct: "5" }] }) },
      expect: [],
    },
  ],
  leverage: [
    { name: "under", expect: [{ rule: "leverage", state: "pass", current: "2.01", limit: "3" }] },
    { name: "over", inputs: { risk: risk({ leverage: "3.0001" }) }, expect: [{ rule: "leverage", state: "breach", current: "3.0001", limit: "3" }] },
  ],
  allowedPrograms: [
    { name: "no planned transaction: no rule", expect: [] },
    { name: "every program allowed", inputs: { programs: ["11111111111111111111111111111111", "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"] }, expect: [{ rule: "allowedPrograms", state: "pass", current: "0", limit: "0" }] },
    {
      name: "a program outside the list, counted once",
      inputs: { programs: ["11111111111111111111111111111111", "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj"] },
      expect: [{ rule: "allowedPrograms", state: "breach", current: "1", limit: "0" }],
    },
    { name: "no allow list in the policy: no rule", policy: { allowedPrograms: undefined }, inputs: { programs: ["BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj"] }, expect: [] },
  ],
  agentDailyProposals: [
    { name: "no count: no rule", expect: [] },
    { name: "under", inputs: { agentProposalsToday: 0 }, expect: [{ rule: "agentDailyProposals", state: "pass", current: "0", limit: "3" }] },
    { name: "over", inputs: { agentProposalsToday: 4 }, expect: [{ rule: "agentDailyProposals", state: "breach", current: "4", limit: "3" }] },
    { name: "agent may not propose", policy: { agent: { mayPropose: false, maxProposalsPerDay: 3, actions: ["alert"] } }, inputs: { agentProposalsToday: 1 }, expect: [{ rule: "agentDailyProposals", state: "breach", current: "1", limit: "0" }] },
    { name: "no agent member: no rule", inputs: { agentProposalsToday: 1, snapshot: { ...fixtureSnapshot, members: fixtureSnapshot.members.filter((m) => m.kind === "human") } }, expect: [] },
  ],
  threshold: [
    { name: "two of three", expect: [{ rule: "threshold", state: "pass", current: "2", limit: "2" }] },
    { name: "one key approves alone", inputs: { snapshot: { ...fixtureSnapshot, threshold: 1 } }, expect: [{ rule: "threshold", state: "breach", current: "1", limit: "2" }] },
    { name: "caller floor", inputs: { onChainFloors: { threshold: 3 } }, expect: [{ rule: "threshold", state: "breach", current: "2", limit: "3" }] },
  ],
  timeLock: [
    { name: "no floor", expect: [{ rule: "timeLock", state: "pass", current: "600", limit: "0" }] },
    { name: "at the floor", inputs: { onChainFloors: { timeLockSec: 600 } }, expect: [{ rule: "timeLock", state: "pass", current: "600", limit: "600" }] },
    { name: "under the floor", inputs: { onChainFloors: { timeLockSec: 900 } }, expect: [{ rule: "timeLock", state: "breach", current: "600", limit: "900" }] },
  ],
  agentPermission: [
    { name: "Initiate only", expect: [{ rule: "agentPermission", state: "pass", current: "1", limit: "1" }] },
    {
      name: "agent can vote",
      inputs: { snapshot: { ...fixtureSnapshot, members: fixtureSnapshot.members.map((m) => (m.kind === "agent" ? { ...m, vote: true } : m)) } },
      expect: [{ rule: "agentPermission", state: "breach", current: "3", limit: "1" }],
    },
    {
      name: "two agents, named by key",
      inputs: { snapshot: { ...fixtureSnapshot, members: [...fixtureSnapshot.members, { key: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz59", initiate: true, vote: true, execute: true, kind: "agent" }] } },
      expect: [
        { rule: `agentPermission:${AGENT}`, state: "pass", current: "1", limit: "1" },
        { rule: "agentPermission:6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz59", state: "breach", current: "7", limit: "1" },
      ],
    },
    { name: "no agent: no rule", inputs: { snapshot: { ...fixtureSnapshot, members: fixtureSnapshot.members.filter((m) => m.kind === "human") } }, expect: [] },
  ],
  spendingLimit: [
    { name: "spent against the amount, raw", expect: [{ rule: `spendingLimit:${LIMIT}`, state: "pass", current: "1750000000", limit: "5000000000" }] },
    {
      name: "usable by the agent key",
      inputs: { snapshot: { ...fixtureSnapshot, spendingLimits: fixtureSnapshot.spendingLimits.map((s) => ({ ...s, members: [...s.members, AGENT] })) } },
      expect: [{ rule: `spendingLimit:${LIMIT}`, state: "breach", current: "5000000000", limit: "0" }],
    },
    { name: "no spending limit: no rule", inputs: { snapshot: { ...fixtureSnapshot, spendingLimits: [] } }, expect: [] },
  ],
};

test("every rule id has a table", () => {
  assert.deepEqual(Object.keys(TABLES).sort(), [...POLICY_RULE_IDS].sort());
});

test("an unsigned squadron gets only the same on-chain checks, including permission and limit breaches", () => {
  for (const row of Object.values(TABLES).flat()) {
    const input = inputs(row.inputs);
    const all = evaluate(policy(row.policy), input);
    const settings = evaluateOnChain(input.snapshot, input.onChainFloors);
    assert.deepEqual(settings, groupByTag(all).onChain, row.name);
    assert.ok(settings.length >= 2);
  }
});

for (const [id, rows] of Object.entries(TABLES) as [PolicyRuleId, Row[]][]) {
  for (const r of rows) {
    test(`${id}: ${r.name}`, () => {
      const out = evaluate(policy(r.policy), inputs(r.inputs));
      const mine = out.filter((e) => e.rule === id || e.rule.startsWith(`${id}:`));
      const onChain = ["threshold", "timeLock", "agentPermission", "spendingLimit"].includes(id);
      assert.deepEqual(mine, r.expect.map((e) => ({ ...e, onChain })));
      for (const e of out) assert.ok(PolicyEvaluationSchema.safeParse(e).success, JSON.stringify(e));
    });
  }
}

test("on-chain rules read the snapshot and ignore the policy document", () => {
  const base = evaluate(policy(), inputs()).filter((e) => e.onChain);
  const loose = policy({ maxLeverage: "100", maxSingleAssetPct: 100, minRunwayMonths: 0, agent: { mayPropose: true, maxProposalsPerDay: 100, actions: ["swap"] }, allowedPrograms: undefined, hedgeBandPct: [] });
  assert.deepEqual(evaluate(loose, inputs()).filter((e) => e.onChain), base);
  const weakened = { ...fixtureSnapshot, threshold: 1, timeLockSec: 0 };
  const after = evaluate(policy(), inputs({ snapshot: weakened, onChainFloors: { timeLockSec: 600 } })).filter((e) => e.onChain);
  assert.deepEqual(after.slice(0, 2), [
    { rule: "threshold", state: "breach", current: "1", limit: "2", onChain: true },
    { rule: "timeLock", state: "breach", current: "0", limit: "600", onChain: true },
  ]);
});

test("the agent-run fixture's evaluations come out of the evaluator, in order", () => {
  const out = evaluate(policy(), inputs({ agentProposalsToday: 0, onChainFloors: { timeLockSec: 600 } }));
  const expected = runFixture.evaluations as PolicyEvaluation[];
  const picked = out.filter((e) => expected.some((x) => x.rule === e.rule));
  assert.deepEqual(picked, expected);
  assert.deepEqual(breaches(out).map((e) => e.rule), ["hedgeBand:SOL"]);
  const g = groupByTag(out);
  assert.ok(g.policy.every((e) => !e.onChain) && g.onChain.every((e) => e.onChain));
  assert.equal(g.policy.length + g.onChain.length, out.length);
});

test("figures that are not exact decimals are refused", () => {
  assert.throws(() => evaluate(policy(), inputs({ risk: risk({ leverage: 2.01 as unknown as string }) })), TypeError);
  assert.throws(() => evaluate(policy(), inputs({ providerSpreadBps: "1e2" })), TypeError);
});
