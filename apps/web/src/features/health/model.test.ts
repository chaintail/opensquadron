import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding, ProposalView } from "@opensquadron/contracts";
import { healthFindings } from "@opensquadron/squads";
import { createFixtureData } from "../../data/fixture/index.ts";
import { evidence, instructions, nonceAccount, recordID } from "./tests/nonce.ts";
import { byCheck, checkIdOf, checkRows, coherent, lingering, summary } from "./model.ts";

const NBSP = "\u00a0";
const NOW = 1_796_385_600_000;
const DAY = 86_400_000;
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

/** Two humans, a 60 s time lock, rent to vault 0, no limits, nothing approved: every check passes. */
function setup() {
  const d = createFixtureData();
  const s = d.snapshot;
  s.members = s.members.filter((m) => m.kind === "human" && m.label !== "Director");
  Object.assign(s, { threshold: 2, timeLockSec: 60, configAuthority: null, rentCollector: s.vaults[0]!.address, spendingLimits: [] });
  const proposals: ProposalView[] = d.proposals.map((p) => ({ ...p, status: p.status === "approved" ? "active" : p.status }));
  instructions(s, proposals);
  const run = () => healthFindings(s, { proposals, nonce: evidence(s, proposals) }, { now: NOW, endpoint: "https://rpc.example", lingerMs: DAY });
  return { s, proposals, run };
}

test("a finding names its check as H1 or as health.H1.timeLock", () => {
  const f = (check: string) => ({ check, verdict: "pass", title: "", inputs: {}, sources: [] }) as Finding;
  assert.equal(checkIdOf(f("H1")), "H1");
  assert.equal(checkIdOf(f("health.H5.approvedUnexecuted")), "H5");
  assert.equal(checkIdOf(f("market.minReceived")), null);
});

test("all pass: the spec's pass evidence, one row per check, H6 and H7 when read", () => {
  const { s, proposals, run } = setup();
  const rows = checkRows(run(), s, proposals);
  assert.deepEqual(rows.map((r) => r.id), ["H1", "H2", "H3", "H4", "H5", "H6", "H7"]);
  assert.deepEqual(
    rows.map((r) => r.evidence),
    [
      `60${NBSP}s between approval and execution.`,
      "2 of 2 must approve.",
      "No config authority. Changes need a vote.",
      "No spending limits.",
      "No overdue or stale approvals can execute.",
      "No nonce markers in the records checked.",
      "Rent returns to Vault 0.",
    ],
  );
  assert.deepEqual(summary(rows), { tone: "pass", text: "7 of 7 checks pass" });
  assert.deepEqual(summary(rows.slice(0, 5)), { tone: "pass", text: "5 of 5 checks pass" });
});

test("H6 and H7 are explicit gaps if a provider omitted them", () => {
  const { s, proposals, run } = setup();
  const rows = checkRows(run().filter((f) => !/H[67]/.test(f.check)), s, proposals);
  assert.deepEqual(rows.filter((r) => !r.ran).map((r) => r.id), ["H6", "H7"]);
  assert.deepEqual(summary(rows), { tone: "review", text: "2 checks incomplete" });
});

test("a zero time lock needs a look and says there is no wait", () => {
  const { s, proposals, run } = setup();
  s.timeLockSec = 0;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[0]!.verdict, "review");
  assert.equal(rows[0]!.evidence, "Approved proposals can execute immediately.");
  assert.deepEqual(summary(rows), { tone: "review", text: "1 check needs review" });
});

test("threshold 1 of 3 with an executing voter is a stop, in the spec's words", () => {
  const { s, proposals, run } = setup();
  s.members.push({ key: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58", initiate: true, vote: true, execute: true, kind: "human" });
  s.threshold = 1;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[1]!.verdict, "stop");
  assert.equal(rows[1]!.evidence, "1 of 3 allows one key to approve and execute.");
  assert.deepEqual(summary(rows), { tone: "stop", text: "1 check fails" });
});

test("a config authority and a spending limit read as the spec's fail lines", () => {
  const { s, proposals, run } = setup();
  s.configAuthority = CONTROLLER;
  s.spendingLimits = createFixtureData().snapshot.spendingLimits;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[2]!.evidence, "One key can change members alone.");
  assert.equal(rows[3]!.evidence, `A key can spend up to 5,000.00${NBSP}USDC every 30 days without a vote.`);
});

test("approved proposals past their lock are counted and listed; ones inside their lock are not", () => {
  const { s, proposals, run } = setup();
  const approve = (index: string, ago: number) => {
    const p = proposals.find((x) => x.index === index)!;
    Object.assign(p, { status: "approved", stale: false, statusAt: NOW - ago, executableAt: NOW - ago + 60_000 });
  };
  approve("5", 2 * DAY);
  approve("6", 3 * DAY);
  approve("7", 60_000);
  const findings = run();
  const rows = checkRows(findings, s, proposals);
  assert.equal(rows[4]!.verdict, "review");
  assert.equal(rows[4]!.evidence, "2 approved proposals can still be executed.");
  assert.deepEqual(lingering(byCheck(findings).get("H5"), proposals).map((p) => p.index), ["5", "6"]);
  assert.deepEqual(lingering(byCheck(run().map((f) => ({ ...f, verdict: "pass" }) as Finding)).get("H5"), proposals), [], "a passing check lists nothing");
});

test("a check with no finding did not run: never a pass, never counted as one", () => {
  const { s, proposals } = setup();
  const rows = checkRows([], s, proposals);
  assert.equal(rows.length, 7);
  assert.ok(rows.every((r) => !r.ran && r.verdict === "review"));
  assert.ok(rows.every((r) => r.evidence === (r.id === "H6" ? "No durable nonce result was supplied." : "This check did not run.")));
  assert.deepEqual(summary(rows), { tone: "review", text: "7 checks incomplete" });
  const some = checkRows(setup().run().filter((f) => !/H3/.test(f.check)), s, proposals);
  assert.equal(summary(some).tone, "review");
});

test("the fixture provider's one pass finding is read for H1 and the rest are not run", () => {
  const d = createFixtureData();
  const rows = checkRows(d.health, d.snapshot, d.proposals);
  assert.equal(rows[0]!.ran, true);
  assert.ok(rows.slice(1).every((r) => !r.ran));
});

test("the worst finding for a check wins", () => {
  const f = (verdict: Finding["verdict"]) => ({ check: "health.H2.threshold", verdict, title: verdict, inputs: {}, sources: [] }) as Finding;
  assert.equal(byCheck([f("pass"), f("stop"), f("review")]).get("H2")!.verdict, "stop");
});

test("H6 with an older missing-result format names the unavailable checks", () => {
  const f = { check: "health.H6.durableNonce", verdict: "review", title: "", inputs: { notRun: "signature scan,member nonce accounts" }, sources: [] } as unknown as Finding;
  const row = checkRows([f], undefined, undefined).find((r) => r.id === "H6");
  assert.equal(row?.evidence, "The nonce result lacks current evidence.");
  assert.match(row?.nonce?.notes.join(" ") ?? "", /member nonce accounts and transaction history/);
});

test("one voter does not imply solo execution when the permissions are separate", () => {
  const { s, proposals, run } = setup();
  s.threshold = 1;
  for (const m of s.members) m.execute = false;
  const row = checkRows(run(), s, proposals)[1]!;
  assert.equal(row.verdict, "review");
  assert.match(row.evidence, /one voter approve alone/);
  assert.doesNotMatch(row.evidence, /execute/);
});

test("a changed threshold, authority, limits or proposal list invalidates the health snapshot", () => {
  const { s, proposals, run } = setup();
  const f = run();
  assert.ok(coherent(f, s, proposals));
  assert.ok(!coherent(f, { ...s, threshold: 1 }, proposals));
  assert.ok(!coherent(f, { ...s, configAuthority: CONTROLLER }, proposals));
  assert.ok(!coherent(f, { ...s, spendingLimits: createFixtureData().snapshot.spendingLimits }, proposals));
  assert.ok(!coherent(f, s, proposals.slice(1)));
  assert.ok(!coherent(f, s, proposals.map((p) => ({ ...p, status: "approved" }))));
});

test("H6 keeps markers, member authority, proposed instructions and coverage gaps together", () => {
  const { s, proposals } = setup();
  instructions(s, proposals, "nonce-mixed");
  const findings = healthFindings(s, { proposals, nonce: evidence(s, proposals, "nonce-mixed") }, { now: NOW, endpoint: "https://rpc.example" });
  const row = checkRows(findings, s, proposals)[5]!;
  assert.equal(row.verdict, "stop");
  assert.equal(row.ran, false);
  assert.match(row.evidence, /transaction referencing a proposal/);
  assert.doesNotMatch(row.evidence, /approval|vote|signed/);
  assert.deepEqual(row.nonce?.accounts, [{ account: nonceAccount, authority: s.members[0]!.key }]);
  assert.deepEqual(row.nonce?.instructions, [{ index: "5", operations: "authorize" }]);
  assert.equal(row.nonce?.references[0]?.signature, recordID);
  assert.equal(row.nonce?.target, "5");
  assert.match(row.nonce!.notes.join(" "), /1 of 2 members/);
  assert.match(row.nonce!.notes.join(" "), /transaction failed/);
});

test("only complete, current H6 scope can show a pass", () => {
  const { s, proposals, run } = setup();
  const finding = run()[5]!;
  const models = [
    { nonceEvidenceVersion: undefined }, { membersChecked: "0" }, { nonceMembers: "unavailable" },
    { referencesInspected: "0" }, { referencesInspected: undefined }, { referenceLimit: "0" },
    { nonceLatestIndex: "9" }, { nonceProposals: "" }, { undecodableInner: "5" }, { historyIssues: "missing" },
    { historyIssues: "unsupported" }, { historyIssues: "signer" }, { notRun: "unknown field" },
    { signatureHits: "99:advanceNonceFirst:invalid" }, { nonceAccounts: "invalid:unknown" },
  ];
  for (const overrides of models) {
    const f = { ...finding, inputs: { ...finding.inputs } };
    for (const [name, value] of Object.entries(overrides)) {
      if (value === undefined) delete f.inputs[name];
      else f.inputs[name] = value;
    }
    const row = checkRows([f], s, proposals)[5]!;
    assert.equal(row.verdict, "review");
    assert.equal(row.ran, false);
    assert.doesNotMatch(row.evidence, /no nonce markers/i);
  }
});

test("a prior clean result cannot vouch for a missing source, unreadable payload or altered authority", () => {
  const { s, proposals, run } = setup();
  const findings = run();
  const h6 = findings[5]!;
  assert.equal(checkRows([{ ...h6, sources: [] }], s, proposals)[5]!.verdict, "review");
  const changed = structuredClone(s);
  changed.members[0]!.key = nonceAccount;
  assert.equal(checkRows(findings, changed, proposals)[5]!.verdict, "review");
  instructions(s, proposals, "nonce-malformed");
  const stale = checkRows(findings, s, proposals)[5]!;
  assert.equal(stale.verdict, "review");
  assert.equal(stale.ran, false);
  assert.equal(stale.nonce?.target, "6");
  proposals.find(p => p.index === "6")!.pdas.transaction = nonceAccount;
  assert.equal(checkRows(findings, s, proposals)[5]!.nonce?.target, undefined);
});

test("missing, unsupported and refused H6 reads distinguish their recovery options", () => {
  const { s, proposals } = setup();
  for (const state of ["nonce-live", "nonce-refused", "nonce-missing", "nonce-failure", "nonce-malformed"]) {
    instructions(s, proposals, state);
    const findings = healthFindings(s, { proposals, nonce: evidence(s, proposals, state) }, { now: NOW, endpoint: "https://rpc.example" });
    const row = checkRows(findings, s, proposals)[5]!;
    assert.equal(row.ran, false);
    assert.equal(row.verdict, "review");
    assert.equal(row.nonce?.members, state === "nonce-refused");
    assert.equal(row.nonce?.target, state === "nonce-malformed" ? "6" : undefined);
    assert.doesNotMatch(row.evidence, /no nonce markers/i);
  }
});

test("an unverified legacy warning stays visible alongside a coverage gap", () => {
  const { s, proposals, run } = setup();
  const f = run().find((v) => v.check.includes("H6"))!;
  Object.assign(f.inputs, { signatureHits: "5", notRun: "member nonce accounts" });
  f.verdict = "stop";
  const row = checkRows([f], s, proposals)[5]!;
  assert.equal(row.ran, false);
  assert.equal(row.verdict, "stop");
  assert.doesNotMatch(row.evidence, /approval|vote|signed/i);
  assert.equal(row.nonce?.references.length, 0);
  assert.equal(row.nonce?.target, undefined);
});

test("an undecodable nonce scan and an empty result cannot pass", () => {
  const { s, proposals, run } = setup();
  const f = run().find((v) => v.check.includes("H6"))!;
  f.inputs.undecodableInner = "6";
  const row = checkRows([f], s, proposals)[5]!;
  assert.equal(row.ran, false);
  assert.equal(row.verdict, "review");
  assert.equal(summary([]).tone, "review");
});

test("spending scope warnings distinguish an outsider and any address", () => {
  const { s, proposals, run } = setup();
  const limit = createFixtureData().snapshot.spendingLimits[0]!;
  s.spendingLimits = [{ ...limit, members: ["11111111111111111111111111111111"] }];
  assert.match(checkRows(run(), s, proposals)[3]!.evidence, /outside the multisig/);
  s.spendingLimits = [{ ...limit, destinations: [] }];
  assert.match(checkRows(run(), s, proposals)[3]!.evidence, /any address/);
});
