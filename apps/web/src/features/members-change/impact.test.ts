import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { impactOf, ruleOf, ruleSummary } from "./impact.ts";
import type { Rule } from "./impact.ts";
import { buildActions, emptyDraft } from "./model.ts";

const NOW = 1_796_385_600_000; // #5 was approved four minutes ago and the current delay is ten minutes.
const lock = (newTimeLock: number): Rule => ({ op: "setTimeLock", newTimeLock });
const threshold = (newThreshold: number): Rule => ({ op: "changeThreshold", newThreshold });

function sample() {
  const { snapshot, proposals } = createFixtureData();
  const approved = proposals.find(p => p.index === "5")!;
  const preview = (rule: Rule, current = snapshot) => impactOf(rule, current, snapshot, proposals, NOW);
  return { snapshot, proposals, approved, preview };
}

test("a shortened wait can be clear at execution, never before the current rule applies to the change", () => {
  const { approved, preview, snapshot } = sample();
  for (const seconds of [0, 60, 599]) {
    const impact = preview(lock(seconds));
    assert.equal(impact.coverage, "known");
    assert.deepEqual(impact.waits, [{
      proposal: approved, current: NOW + 360_000, proposed: approved.statusAt + seconds * 1000, votes: 0,
    }]);
    assert.match(ruleSummary(lock(seconds), snapshot), /2 approvals and the current wait of 10 min.*could run immediately/);
  }
});

test("extending a wait, even after it ended, uses the original approval time", () => {
  const { approved, snapshot, proposals } = sample();
  const rule = lock(3600);
  const { waits } = impactOf(rule, snapshot, snapshot, proposals, NOW + 1_200_000);
  assert.equal(waits[0]?.proposed, approved.statusAt + 3_600_000);
  assert.match(ruleSummary(rule, snapshot), /could still run first/);
  snapshot.timeLockSec = 0;
  snapshot.threshold = 1;
  approved.threshold = 1;
  approved.executableAt = approved.statusAt;
  assert.equal(impactOf(rule, snapshot, snapshot, proposals, NOW).waits[0]?.current, approved.statusAt);
  assert.match(ruleSummary(rule, snapshot), /1 approval before/);
});

test("stale approved vault items survive, config and batch items are outside the vault projection", () => {
  const { snapshot, approved, preview } = sample();
  snapshot.staleTransactionIndex = approved.index;
  approved.stale = true;
  assert.equal(preview(lock(0)).waits[0]?.proposal.index, "5");
  for (const kind of ["config", "batch"] as const) {
    approved.kind = kind;
    assert.deepEqual(preview(lock(0)), { coverage: "known", waits: [] });
  }
  approved.kind = "vault";
  for (const status of ["active", "cancelled", "executed", "rejected", "draft"] as const) {
    approved.status = status;
    assert.deepEqual(preview(lock(0)), { coverage: "known", waits: [] });
  }
});

test("a threshold change keeps timing and existing member votes, never automatic cancellation", () => {
  const { approved, snapshot, preview } = sample();
  const retained = snapshot.members.find(m => !m.vote)!.key;
  approved.cancelled = [retained, retained, snapshot.createKey];
  for (const required of [1, 3]) {
    const rule = threshold(required);
    const row = preview(rule).waits[0]!;
    assert.equal(row.current, row.proposed);
    assert.equal(row.votes, 1);
    assert.match(ruleSummary(rule, snapshot), /stay approved.*never automatic/);
  }
});

test("a missing read, invalid clock, changed authorities, permissions or rule withhold the estimates", () => {
  const { snapshot, proposals, preview } = sample();
  const unknown = { coverage: "unknown", waits: [] };
  assert.deepEqual(impactOf(lock(0), snapshot, undefined, proposals, NOW), unknown);
  assert.deepEqual(impactOf(lock(0), snapshot, snapshot, undefined, NOW), unknown);
  assert.deepEqual(impactOf(lock(0), snapshot, snapshot, proposals, NaN), unknown);
  const mismatches: Partial<SquadronSnapshot>[] = [
    { timeLockSec: 0 }, { threshold: 1 }, { configAuthority: snapshot.createKey },
    { multisig: snapshot.createKey }, { createKey: snapshot.multisig },
    ...(["execute", "vote", "initiate"] as const).map(permission => ({
      members: snapshot.members.map((m, i) => i === 0 ? { ...m, [permission]: !m[permission] } : m),
    })),
  ];
  for (const change of mismatches) assert.deepEqual(preview(lock(0), { ...snapshot, ...change }), unknown);
  const reordered = snapshot.members.slice().reverse().map(m => ({ ...m, label: "Cosmetic" }));
  assert.equal(preview(lock(0), { ...snapshot, members: reordered }).coverage, "known");
  snapshot.configAuthority = snapshot.createKey;
  assert.deepEqual(preview(lock(0)), unknown);
});

test("unknown coverage on conflicting or duplicate history, u64 overflow or invalid index", () => {
  const { snapshot, approved, proposals, preview } = sample();
  const unknown = { coverage: "unknown", waits: [] };
  for (const index of ["0", "05", "9", "18446744073709551616"]) {
    approved.index = index;
    assert.deepEqual(preview(lock(0)), unknown);
  }
  approved.index = "5";
  approved.read.match = false;
  assert.deepEqual(preview(lock(0)), unknown);
  approved.read.match = true;
  proposals.push(approved);
  assert.deepEqual(preview(lock(0)), unknown);
  proposals.pop();
  snapshot.transactionIndex = "18446744073709551616";
  assert.deepEqual(preview(lock(0)), unknown);
});

test("a gap, closed account, or independent index change qualifies remaining estimates", () => {
  const { snapshot, proposals, preview } = sample();
  assert.equal(preview(lock(0), { ...snapshot, transactionIndex: "9" }).coverage, "partial");
  assert.equal(preview(lock(0), { ...snapshot, staleTransactionIndex: "2" }).coverage, "partial");
  proposals.splice(proposals.findIndex(p => p.index === "1"), 1);
  assert.equal(preview(lock(0)).coverage, "partial");
  snapshot.transactionIndex = "18446744073709551615";
  assert.equal(preview(lock(0)).coverage, "partial");
  assert.equal(preview(lock(0)).waits[0]?.proposal.index, "5");
});

test("inconsistent or incomplete approval receipts stay out of the projection", () => {
  const change: Array<(p: ProposalView) => void> = [
    p => { p.threshold = 1; },
    p => { p.stale = true; },
    p => { delete p.executableAt; },
    p => { p.executableAt = NOW + 1; },
    p => { p.statusAt = NOW + 1; p.executableAt = NOW + 600_001; },
    p => { p.read.endpoints[1] = p.read.endpoints[0]; },
    p => { p.read.accounts.pop(); },
    p => { p.read.accounts[0]!.slot = -1; },
    p => { p.read.accounts[0]!.dataHash = ""; },
  ];
  for (const set of change) {
    const { approved, preview } = sample();
    set(approved);
    assert.deepEqual(preview(lock(0)), { coverage: "partial", waits: [] });
  }
});

test("only actionable, whole seconds and legal thresholds can produce a rule", () => {
  const { snapshot, preview } = sample();
  assert.equal(ruleOf([{ op: "setRentCollector", newRentCollector: null }]), undefined);
  for (const timeLock of ["-1", "1.5", "7776001", "1e3", "600"]) {
    assert.equal(buildActions({ ...emptyDraft("timelock"), timeLock }, snapshot).ok, false);
  }
  for (const timeLock of ["0", "7776000"]) {
    const built = buildActions({ ...emptyDraft("timelock"), timeLock }, snapshot);
    assert.ok(built.ok);
    assert.deepEqual(ruleOf(built.actions), lock(Number(timeLock)));
  }
  for (const invalid of [lock(-1), lock(7_776_001), threshold(0), threshold(4)]) {
    assert.equal(preview(invalid).coverage, "unknown");
  }
});
