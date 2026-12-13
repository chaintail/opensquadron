import { test } from "node:test";
import assert from "node:assert/strict";
import runJson from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { buildWhy, firedEvaluation, formatUnit, hasCoingecko, hasStale, readingsFor, runIdOf, splitRule } from "./model.ts";

const fixture = (): AgentRunRecord => structuredClone(AgentRunRecordSchema.parse(runJson));

test("a memo names its run; any other memo or none names no run", () => {
  assert.equal(runIdOf("agent:run-20261204-1150"), "run-20261204-1150");
  assert.equal(runIdOf("Contractor invoice 2026-11"), null);
  assert.equal(runIdOf(undefined), null);
  assert.equal(runIdOf("agent:"), null);
});

test("rule names split into rule and subject", () => {
  assert.deepEqual(splitRule("hedgeBand:SOL"), { id: "hedgeBand", subject: "SOL" });
  assert.deepEqual(splitRule("runway"), { id: "runway" });
  assert.equal(splitRule("nonsense"), null);
});

test("values read in the unit of their rule", () => {
  assert.equal(formatUnit("pct", "71.4"), "71.4%");
  assert.equal(formatUnit("pct", "50"), "50%");
  assert.equal(formatUnit("pct", "14.59"), "14.6%");
  assert.equal(formatUnit("bps", "98"), "0.98%");
  assert.equal(formatUnit("bps", "100"), "1.00%");
  assert.equal(formatUnit("months", "8"), "8.0 months");
  assert.equal(formatUnit("x", "2.01"), "2.01x");
  assert.equal(formatUnit("sec", "600"), "600 s");
});

test("the fixture run: the rule that fired, the numbers and their readings", () => {
  const run = fixture();
  assert.equal(firedEvaluation(run)?.rule, "hedgeBand:SOL");
  const m = buildWhy(run)!;
  assert.equal(m.rule?.text, "Hedge band SOL 71.4%, max 50%");
  assert.equal(m.rule?.onChain, false);
  assert.deepEqual(m.rows.map((r) => [r.key, r.value]), [["before", "71.4%"], ["after", "36.4%"]]);
  for (const r of m.rows) assert.ok(r.readings.length >= 1 && r.readings.length <= 2, "a reading behind every number");
  assert.deepEqual(m.rows[0]!.readings.map((r) => r.source), ["coingecko", "chain"]);
  assert.ok(m.reason?.text.startsWith("hedgeBand:SOL is 71.4%"));
  assert.equal(hasCoingecko(m), true);
});

test("a swap run adds the pool impact with its limit", () => {
  const run = fixture();
  run.evaluations = [
    { rule: "singleAsset:JUP", state: "breach", current: "18", limit: "10", onChain: false },
    { rule: "poolImpact:JUP", state: "pass", current: "98", limit: "100", onChain: false },
  ];
  run.options[0]!.effect = { "singleAsset:JUP": "9.8", poolImpactBps: "98" };
  run.chosen = { id: run.options[0]!.id, by: "model", model: "m", reason: "Sell in tranches." };
  const m = buildWhy(run)!;
  assert.equal(m.rule?.text, "Single asset JUP 18%, max 10%");
  assert.deepEqual(m.rows.map((r) => [r.key, r.value, r.limit]), [["before", "18%", undefined], ["after", "9.8%", undefined], ["impact", "0.98%", "max 1.00%"]]);
  assert.ok(m.rows.length <= 4);
});

test("on-chain rules and min bounds read right", () => {
  const run = fixture();
  run.evaluations = [{ rule: "runway", state: "breach", current: "3.5", limit: "6", onChain: false }, { rule: "threshold", state: "breach", current: "1", limit: "2", onChain: true }];
  run.options = [];
  run.chosen = undefined;
  assert.equal(buildWhy(run)!.rule?.text, "Runway 3.5 months, min 6.0 months");
  run.evaluations = run.evaluations.slice(1);
  const m = buildWhy(run)!;
  assert.equal(m.rule?.onChain, true);
  assert.equal(m.rule?.text, "Threshold 1, min 2");
});

test("a run with nothing to say gives no panel", () => {
  const run = fixture();
  run.evaluations = [];
  run.options = [];
  run.chosen = undefined;
  assert.equal(buildWhy(run), null);
});

test("readings only use distinct sources matching the subject and pool", () => {
  const run = fixture();
  assert.deepEqual(readingsFor(run.inputs, "JUP").map((r) => r.name), ["price.JUP", "vault.0.JUP.amount"]);
  assert.deepEqual(readingsFor(run.inputs, "ZZZ"), []);
  assert.deepEqual(readingsFor(run.inputs, "JUP", "pool."), []);
  assert.equal(readingsFor([], "SOL").length, 0);
});

test("a different asset’s pool limit never appears on the chosen effect", () => {
  const run = fixture();
  run.evaluations = [
    { rule: "singleAsset:JUP", state: "breach", current: "18", limit: "10", onChain: false },
    { rule: "poolImpact:SOL", state: "pass", current: "89", limit: "100", onChain: false },
  ];
  run.options[0]!.effect = { "singleAsset:JUP": "9.8", poolImpactBps: "98" };
  run.chosen = { id: run.options[0]!.id, by: "rule", reason: "Reduce exposure." };
  assert.equal(buildWhy(run)!.rows.at(-1)!.limit, undefined);
});

test("the stale header agrees with each historical source chip at the exact boundary", () => {
  const model = buildWhy(fixture())!;
  const first = model.shown[0]!;
  first.sourceAt = first.observedAt - 60_000;
  assert.equal(hasStale(model), false);
  first.sourceAt -= 1;
  assert.equal(hasStale(model), true);
  first.sourceAt = first.observedAt + 1;
  assert.equal(hasStale(model), true);
  first.sourceAt = first.observedAt;
  assert.equal(hasStale(model, first.observedAt - 1), true);
});
