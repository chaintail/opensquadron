import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { CLEAR, filteredHref, matchesFilters, matchesSearch, proposalNumber, readFilters } from "./inbox.ts";
import { detailHref, dockState, executionBlock, needsYou, proposalDescription, simView, timeLockLine, unverifiedMints } from "./model.ts";
import { cancellationVotes, duration, unlockTime } from "./timing.ts";

function setup() {
  const { snapshot, proposals } = createFixtureData();
  const five = proposals.find(p => p.index === "5")!;
  const six = proposals.find(p => p.index === "6")!;
  const seven = proposals.find(p => p.index === "7")!;
  delete five.executeCheck;
  const key = five.creator;
  const me = { canSign: true, key };
  const now = five.executableAt!;
  return { snapshot, five, six, seven, key, me, now };
}

test("only a canonical whole proposal number can leave local search for a direct read", () => {
  for (const digits of ["1", "9007199254740993", "18446744073709551615"]) {
    for (const prefix of ["", "#", "proposal #", "Proposal  #"]) {
      assert.equal(proposalNumber(" " + prefix + digits + " "), digits);
    }
  }
  for (const value of [
    "", "0", "01", "-1", "+1", "1e3", "1.00", "1,000", "1\n2", "1 2", "1/2", "# 1", "#001", "proposal 6",
    "Proposal #01", "Proposal #1 sent", "#5?tab=needs", "#5/sign", "#5\u200f", "９", "1 USDC", setup().five.creator,
    "https://example.invalid/proposals/3", "18446744073709551616", "1".repeat(160),
  ]) assert.equal(proposalNumber(value), undefined, value);
});

test("local matching includes number, memo, member, amount, market, kind and exact account addresses", () => {
  const { snapshot, five, six, seven } = setup();
  five.memo = "Monthly allocation";
  assert.ok(matchesSearch(five, snapshot, "Proposal #5"));
  six.memo = "Payment for proposal #5";
  assert.ok(matchesSearch(six, snapshot, "proposal #5"));
  assert.ok(matchesSearch(six, snapshot, "5"));
  const swap = five.actions.find(a => a.kind === "swap")!;
  for (const q of ["#5", " Monthly  ALLOCATION ", "controller", "Swap", "1,000 USDC", swap.minBuyAmount, five.pdas.proposal, swap.buy.mint]) {
    assert.ok(matchesSearch(five, snapshot, q), q);
  }
  assert.ok(matchesSearch(six, snapshot, "Treasury agent"));
  assert.ok(matchesSearch(seven, snapshot, seven.actions.find(a => a.kind === "unknown")!.programId));
  assert.equal(matchesSearch(five, snapshot, "#55"), false);
  assert.equal(matchesSearch(five, snapshot, swap.buy.mint.toLowerCase()), false);
  swap.minBuyAmount = "9007199254740993.000001";
  assert.ok(matchesSearch(five, snapshot, "9007199254740993.000001"));
  assert.equal(matchesSearch(five, snapshot, "9007199254740992.000001"), false);
});

test("selectors round trip while query text, untrusted parameters and invalid vault or action values stay out", () => {
  const { five } = setup();
  const filters = readFilters(new URLSearchParams("stage=ready&kind=Swap&vault=0&q=reserve"), "active", false);
  const url = filteredHref(detailHref(five.multisig, "5", "active"), filters);
  assert.equal(url, `/s/${five.multisig}/proposals/5?tab=active&stage=ready&kind=Swap&vault=0`);
  assert.deepEqual(readFilters(new URLSearchParams("stage=vote&kind=wallet&vault=256"), "active", true), CLEAR);
  assert.deepEqual(readFilters(new URLSearchParams("stage=ready&kind=wallet&vault=01"), "history", false), CLEAR);
});

test("one millisecond matters, even for a swap. A lock alone never authorizes execution", () => {
  const { snapshot, five, now, me } = setup();
  const stage = (at: number, value: "waiting" | "ready") => matchesFilters(five, snapshot, me, at, { ...CLEAR, stage: value });
  assert.equal(unlockTime(five, snapshot), now);
  assert.ok(stage(now - 1, "waiting"));
  assert.equal(stage(now - 1, "ready"), false);
  assert.ok(stage(now, "ready"));
  assert.equal(stage(now, "waiting"), false);
  assert.equal(dockState(five, snapshot, me, now - 1).kind, "locked");
  assert.deepEqual(dockState(five, snapshot, me, now), { kind: "ready", canExecute: false, canCancel: true });
  five.executeCheck = { scope: "innerAsVault", verdict: "confirmed", diffs: [] };
  assert.equal(dockState(five, snapshot, me, now).kind, "execFailed");
  five.executeCheck.scope = "execute";
  assert.deepEqual(dockState(five, snapshot, me, now), { kind: "ready", canExecute: true, canCancel: true });
});

test("missing, unsafe or mismatched reads never advertise execution. A voter can still cancel", () => {
  const { snapshot, five, now, me } = setup();
  for (const at of [undefined, NaN, Infinity, now - 1, now + 1]) {
    const p = { ...five, executableAt: at };
    assert.equal(unlockTime(p, snapshot), undefined);
    assert.equal(needsYou(p, snapshot, me, now), false);
    assert.deepEqual(dockState(p, snapshot, me, now), { kind: "execFailed", canCancel: true, reason: "Unlock time unverified" });
  }
  assert.equal(unlockTime(five, { ...snapshot, timeLockSec: 0 }), undefined);
  assert.equal(unlockTime(five, { ...snapshot, threshold: 1 }), undefined);
  five.read.match = false;
  assert.equal(dockState(five, snapshot, me, now).kind, "mismatch");
});

test("an approved stale vault survives a settings change. Stale settings proposals can only be cancelled", () => {
  const { snapshot, five, now, me } = setup();
  five.stale = true;
  assert.equal(unlockTime(five, snapshot), now);
  assert.ok(needsYou(five, snapshot, me, now));
  assert.equal(dockState(five, snapshot, me, now).kind, "ready");
  five.kind = "config";
  assert.equal(unlockTime(five, snapshot), undefined);
  assert.deepEqual(dockState(five, snapshot, me, now), { kind: "execFailed", reason: "Stale settings change", canCancel: true });
  assert.equal(needsYou(five, snapshot, me, now), false);
});

test("cancel votes drop former members, keep members with changed roles and never pause the lock", () => {
  const { snapshot, five, now, me, key } = setup();
  const changed = snapshot.members.find(m => !m.vote)!;
  const former = five.pdas.transaction;
  assert.deepEqual(cancellationVotes([former, changed.key, changed.key, key], snapshot.members.map(m => m.key)), [changed.key, key]);
  five.cancelled = [key];
  assert.deepEqual(dockState(five, snapshot, me, now - 1), { kind: "locked", executableAt: now, canCancel: false });
  five.executeCheck = { scope: "execute", verdict: "confirmed", diffs: [] };
  assert.deepEqual(dockState(five, snapshot, me, now), { kind: "ready", canExecute: true, canCancel: false });
  assert.equal(dockState(five, snapshot, { ...me, canSign: false }, now).kind, "watch");
  five.status = "cancelled";
  assert.equal(dockState(five, snapshot, me, now).kind, "cancelled");
});

test("unknown, missing and stale active instructions never invite approval or execution", () => {
  const { snapshot, five, seven, me, now } = setup();
  for (const actions of [seven.actions, []]) {
    const p: ProposalView = { ...five, actions };
    assert.equal(executionBlock(p, snapshot), "Unknown instruction");
    assert.ok(matchesFilters(p, snapshot, me, now, { ...CLEAR, stage: "blocked" }));
    assert.equal(matchesFilters(p, snapshot, me, now, { ...CLEAR, stage: "ready" }), false);
    assert.deepEqual(dockState(p, snapshot, me, now), { kind: "unknown", canCancel: true, canReject: false });
  }
  assert.ok(matchesFilters(seven, snapshot, me, now, { ...CLEAR, stage: "vote" }));
  assert.equal(dockState({ ...seven, stale: true }, snapshot, me, now).kind, "none");
  assert.equal(dockState({ ...five, kind: "batch" }, snapshot, me, now).kind, "none");
});

test("untrusted ticker and wrong simulation scope are never treated as verified", () => {
  const { five } = setup();
  const swap = five.actions.find(a => a.kind === "swap")!;
  swap.buy.symbol = "FORGED";
  assert.deepEqual(unverifiedMints(swap), [swap.buy.mint]);
  assert.doesNotMatch(JSON.stringify(proposalDescription(swap)), /FORGED/);
  five.simulation = { scope: "execute", verdict: "confirmed", diffs: [] };
  assert.equal(simView(five).verdict, "review");
});

test("time locks keep seconds and thresholds above ten without truncation", () => {
  const { snapshot } = setup();
  assert.equal(duration(90061), "1 d 1 h 1 min 1 s");
  assert.match(timeLockLine({ ...snapshot, timeLockSec: 61, threshold: 13 }), /1 min 1 s.*13 approvals/);
  assert.match(timeLockLine({ ...snapshot, timeLockSec: 0, threshold: 1 }), /No time lock after 1 approval\./);
});

test("a locked execute check remains waiting until chain evidence catches up", () => {
  const { snapshot, five, now, me } = setup();
  five.executeCheck = { scope: "execute", verdict: "unconfirmed", reason: "locked", diffs: [] };
  assert.equal(needsYou(five, snapshot, me, now), false);
  assert.ok(matchesFilters(five, snapshot, me, now, { ...CLEAR, stage: "waiting" }));
  assert.equal(matchesFilters(five, snapshot, me, now, { ...CLEAR, stage: "ready" }), false);
  assert.equal(matchesFilters(five, snapshot, me, now, { ...CLEAR, stage: "blocked" }), false);
});
