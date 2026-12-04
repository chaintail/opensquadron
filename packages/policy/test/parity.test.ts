import { test } from "node:test";
import assert from "node:assert/strict";
import * as contracts from "@opensquadron/contracts/agentic";
import runFixture from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import cardFixture from "@opensquadron/contracts/fixtures/agentic/card-risk.json" with { type: "json" };
import { canonicalJson, permissionMask, policyBody, policyShapeProblems, policySigningMessage } from "../src/index.ts";
import { PERMISSION, RULES } from "../src/rules.ts";
import { fixturePolicy, fixtureSnapshot, MULTISIG } from "./helpers.ts";

test("canonicalJson gives the contracts bytes", () => {
  for (const v of [fixturePolicy, runFixture, cardFixture, fixtureSnapshot, { b: 1, a: [null, true, "é "], c: undefined }]) {
    assert.equal(canonicalJson(v), contracts.canonicalJson(v));
  }
  assert.throws(() => canonicalJson({ x: 0.5 }));
});

test("rule table, permission bits, body and signing message match contracts", () => {
  assert.deepEqual(RULES, contracts.POLICY_RULES);
  assert.deepEqual(PERMISSION, contracts.PERMISSION_MASK);
  assert.deepEqual(policyBody(fixturePolicy), contracts.policyBody(fixturePolicy));
  assert.equal(policySigningMessage(MULTISIG, fixturePolicy), contracts.policySigningMessage(MULTISIG, fixturePolicy));
  const agent = fixtureSnapshot.members.find((m) => m.kind === "agent")!;
  assert.equal(permissionMask(agent), contracts.PERMISSION_MASK.initiate);
});

test("the shape check agrees with PolicySchema", () => {
  const cases: unknown[] = [
    fixturePolicy,
    { ...fixturePolicy, version: 0 },
    { ...fixturePolicy, hash: fixturePolicy.hash.toUpperCase() },
    { ...fixturePolicy, maxPoolImpactBps: 10001 },
    { ...fixturePolicy, minRunwayMonths: 2.5 },
    { ...fixturePolicy, maxLeverage: "3.5" },
    { ...fixturePolicy, hedgeBandPct: [{ symbol: "SOL", min: 60, max: 50 }] },
    { ...fixturePolicy, agent: { ...fixturePolicy.agent, actions: ["withdraw"] } },
    { ...fixturePolicy, allowedPrograms: undefined },
    { ...fixturePolicy, allowedPrograms: ["not-an-address"] },
    { ...fixturePolicy, signedBy: "x" },
  ];
  for (const c of cases) {
    assert.equal(policyShapeProblems(c).length === 0, contracts.PolicySchema.safeParse(c).success, JSON.stringify(c).slice(0, 200));
  }
});
