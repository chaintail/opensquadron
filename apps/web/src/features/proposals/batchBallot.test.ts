import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProposalView } from "@opensquadron/contracts";
import { batchVersion } from "../../data/api/batch.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { batchVote, missingBatchItem } from "./batchBallot.ts";
import { dockState, needsYou, signHref } from "./model.ts";
import { matchesFilters } from "./inbox.ts";

function fixture() {
  const { proposals, snapshot } = createFixtureData();
  const p: ProposalView = { ...proposals.find(row => row.index === "5")!, kind: "batch", actions: [] };
  const me = snapshot.members.find(m => m.vote && m.execute && m.kind === "human")!;
  const viewer = { key: me.key, canSign: true };
  p.read = {
    match: true, endpoints: ["https://one.invalid", "https://two.invalid"],
    accounts: [p.multisig, p.pdas.proposal, p.pdas.transaction].map(address => ({ address, slot: 500, dataHash: "a".repeat(64) })),
  };
  return { p, snapshot, viewer, me };
}

test("only a current active batch can accept rejection, including a switch from approval", () => {
  const { p, snapshot, viewer, me } = fixture();
  const decide = () => batchVote(p, snapshot, viewer, []);
  p.status = "active";
  p.approved = [];
  assert.equal(decide()?.action, "reject");
  assert.equal(decide()?.replacesApproval, false);
  assert.equal(decide()?.target, 2);
  p.approved = [me.key];
  assert.equal(decide()?.action, "reject");
  assert.equal(decide()?.replacesApproval, true);
  p.approved = [];
  p.rejected = [me.key];
  assert.equal(decide()?.action, null);
  assert.equal(decide()?.voted, true);
  p.rejected = [];
  p.stale = true;
  snapshot.staleTransactionIndex = p.index;
  assert.equal(decide(), undefined);
});

test("approved stale batches retain earlier votes from current members and drop former members on the next ballot", () => {
  const { p, snapshot, viewer, me } = fixture();
  const formerVoter = snapshot.members.find(m => m.vote && m.key !== me.key)!;
  const formerMember = snapshot.createKey;
  formerVoter.vote = false;
  snapshot.staleTransactionIndex = p.index;
  p.stale = true;
  p.rejectCutoff = 1;
  p.cancelled = [formerMember, formerVoter.key];
  assert.deepEqual(batchVote(p, snapshot, viewer, []), {
    action: "cancel", count: 1, target: 2, voted: false, replacesApproval: false,
    retainedAfterRoleChange: true, formerMemberVotes: true,
  });
  assert.equal(batchVote(p, snapshot, { key: formerVoter.key, canSign: true }, [])?.action, null);
  // A lowered threshold cannot retroactively mark the proposal Cancelled.
  snapshot.threshold = p.threshold = 1;
  p.rejectCutoff = 2;
  const stillApproved = batchVote(p, snapshot, viewer, []);
  assert.equal(stillApproved?.count, stillApproved?.target);
  assert.equal(stillApproved?.action, "cancel");
  p.cancelled.push(me.key);
  assert.equal(batchVote(p, snapshot, viewer, [])?.action, null);
});

test("no batch route for observers, agents, nonvoters, invalid reads or a conflicting roster", () => {
  const { p, snapshot, viewer, me } = fixture();
  for (const status of ["active", "approved"] as const) {
    const current = { ...p, status, approved: status === "active" ? [] : p.approved };
    assert.ok(batchVote(current, snapshot, viewer, [])?.action);
    for (const who of [{ ...viewer, canSign: false }, { key: null, canSign: false }, { key: snapshot.createKey, canSign: true }]) {
      assert.equal(batchVote(current, snapshot, who, [])?.action, null);
    }
    assert.equal(batchVote(current, snapshot, viewer, [me.key])?.action, null);
    const agent = structuredClone(snapshot);
    agent.members.find(m => me.key === m.key)!.kind = "agent";
    assert.equal(batchVote(current, agent, viewer, [])?.action, null);
    agent.members.find(m => me.key === m.key)!.vote = false;
    assert.equal(batchVote({ ...current, rejectCutoff: 1 }, agent, viewer, [])?.action, null);
    for (const change of [{ multisig: snapshot.createKey }, { threshold: 1 }, { staleTransactionIndex: p.index },
      { transactionIndex: "1" }, { members: [...snapshot.members, me] }]) {
      assert.equal(batchVote(current, { ...snapshot, ...change }, viewer, []), undefined);
    }
    const badReads = [{ ...p.read, match: false }, { ...p.read, accounts: p.read.accounts.slice(1) },
      { ...p.read, endpoints: ["https://one.invalid/a", "https://one.invalid/b"] as [string, string] }];
    for (const read of badReads) assert.equal(batchVote({ ...current, read }, snapshot, viewer, []), undefined);
  }
});

test("negative-only choices never suggest signing a transaction, approval or execution in the inbox", () => {
  const { p, snapshot, viewer } = fixture();
  for (const status of ["draft", "active", "approved", "cancelled", "rejected", "executed"] as const) {
    const row = { ...p, status, approved: status === "active" ? [] : p.approved };
    const now = p.statusAt + 1_000_000;
    const action = batchVote(row, snapshot, viewer, [])?.action;
    assert.equal(action, status === "approved" ? "cancel" : status === "active" ? "reject" : undefined);
    if (action) assert.equal(signHref(row.multisig, row.index, action), `/s/${p.multisig}/proposals/5/sign/${action}`);
    assert.equal(needsYou(row, snapshot, viewer, now), false);
    assert.equal(dockState(row, snapshot, viewer, now).kind, "none");
    assert.equal(matchesFilters(row, snapshot, viewer, now, { stage: "ready", kind: "all", vault: "all" }), false);
  }
  assert.equal(batchVote({ ...p, kind: "vault" }, snapshot, viewer, []), undefined);
});

test("a missing item is distinct from a conflicting or incomplete parent read", () => {
  const { p } = fixture();
  const missing = { code: "NOT_FOUND", batchVersion: batchVersion(p) };
  assert.equal(missingBatchItem(p, missing), true);
  assert.equal(missingBatchItem({ ...p, status: "cancelled" }, missing), false);
  const changed = structuredClone(p);
  changed.read.accounts[2]!.dataHash = "e".repeat(64);
  assert.equal(missingBatchItem(changed, missing), false);
  for (const error of [new Error("The batch changed"), null, { code: "NOT_FOUND" },
    { code: "INVALID_DATA" }, { code: "ENDPOINT_MISMATCH" }]) {
    assert.equal(missingBatchItem(p, error), false);
  }
});
test("uncorroborated fresh approvals and prior voters do not masquerade as valid cancellation opportunities", () => {
  const { p, snapshot, viewer } = fixture();
  for (const patch of [{ approved: [] }, { approved: [p.approved[0]!] }, { creator: snapshot.createKey },
    { cancelled: [snapshot.createKey] }, { cancelled: [...p.approved] }, { rejected: [...p.approved] }]) {
    assert.equal(batchVote({ ...p, ...patch }, snapshot, viewer, []), undefined);
  }
  p.stale = true;
  snapshot.staleTransactionIndex = p.index;
  p.creator = snapshot.createKey;
  p.approved = [snapshot.createKey];
  assert.equal(batchVote(p, snapshot, viewer, [])?.action, "cancel");
});
