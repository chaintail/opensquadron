import { test } from "node:test";
import assert from "node:assert/strict";
import type { Finding, ProposalView } from "@opensquadron/contracts";
import { healthFindings } from "@opensquadron/squads";
import { createFixtureData } from "../../data/fixture/index.ts";
import { byCheck, checkIdOf, checkRows, lingering, summary } from "./model.ts";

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
  const nonce = { signatures: { proposalsScanned: proposals.length, hits: [] }, accounts: { found: [] } };
  const run = () => healthFindings(s, { proposals, nonce }, { now: NOW, endpoint: "https://rpc.example", lingerMs: DAY });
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
      `60${NBSP}s between approval and execute.`,
      "2 of 2 must approve.",
      "No config authority. Changes need a vote.",
      "No spending limits.",
      "None waiting.",
      "No durable nonce in use.",
      "Rent returns to Vault 0.",
    ],
  );
  assert.deepEqual(summary(rows), { tone: "pass", text: "7 of 7 checks pass" });
  assert.deepEqual(summary(rows.slice(0, 5)), { tone: "pass", text: "5 of 5 checks pass" });
});

test("H6 and H7 are absent until a finding for them is read", () => {
  const { s, proposals, run } = setup();
  const rows = checkRows(run().filter((f) => !/H[67]/.test(f.check)), s, proposals);
  assert.deepEqual(rows.map((r) => r.id), ["H1", "H2", "H3", "H4", "H5"]);
});

test("a zero time lock needs a look and says there is no wait", () => {
  const { s, proposals, run } = setup();
  s.timeLockSec = 0;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[0]!.verdict, "review");
  assert.equal(rows[0]!.evidence, "No wait between approval and execute.");
  assert.deepEqual(summary(rows), { tone: "review", text: "1 check needs a look" });
});

test("threshold 1 of 3 with an executing voter is a stop, in the spec's words", () => {
  const { s, proposals, run } = setup();
  s.members.push({ key: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58", initiate: true, vote: true, execute: true, kind: "human" });
  s.threshold = 1;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[1]!.verdict, "stop");
  assert.equal(rows[1]!.evidence, "1 of 3 lets one key move funds alone.");
  assert.deepEqual(summary(rows), { tone: "stop", text: "1 check fails" });
});

test("a config authority and a spending limit read as the spec's fail lines", () => {
  const { s, proposals, run } = setup();
  s.configAuthority = CONTROLLER;
  s.spendingLimits = createFixtureData().snapshot.spendingLimits;
  const rows = checkRows(run(), s, proposals);
  assert.equal(rows[2]!.evidence, "One key can change members alone.");
  assert.equal(rows[3]!.evidence, `1 limit lets a key spend 5,000.00${NBSP}USDC a month without a vote.`);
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
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => !r.ran && r.verdict === "review" && r.evidence === "This check did not run."));
  assert.deepEqual(summary(rows), { tone: "review", text: "5 checks need a look" });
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

test("H6 that ran in part names the parts that did not run", () => {
  const f = { check: "health.H6.durableNonce", verdict: "review", title: "", inputs: { notRun: "signature scan,member nonce accounts" }, sources: [] } as unknown as Finding;
  const row = checkRows([f], undefined, undefined).find((r) => r.id === "H6");
  assert.equal(row?.evidence, "Part of this check did not run: signature scan, member nonce accounts.");
});
