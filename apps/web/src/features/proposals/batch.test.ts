import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { actionHeading, amountLine, approvalRows, dockState, executionBlock, kindWord, needsYou, stripAmount } from "./model.ts";
import { batchFailure, batchIdentity, consistentProgress, firstInGroup, itemNumber, outstanding } from "./batch.ts";

const data = createFixtureData();
const snapshot = data.snapshot;
const member = snapshot.members.find(m => m.vote && m.execute)!;
const creator = { key: member.key, canSign: true };
const proposal: ProposalView = { ...data.proposals.find(row => row.index === "2")!, kind: "batch", approved: [] };

test("batch pages use exact one-based u32 ordinals, including the final short group", () => {
  for (const n of [1, 5, 6, 7, 10, 11, 4294967295]) assert.equal(itemNumber(String(n)), n);
  assert.deepEqual([1, 5, 6, 7, 10, 11, 4294967295].map(firstInGroup), [1, 1, 6, 6, 6, 11, 4294967291]);
  for (const n of ["0", "01", " -1", "-1", "0.4", "1e1", "0x6", "#2", "", "4294967296", "9007199254740993"]) assert.equal(itemNumber(n), null);
  assert.equal(itemNumber("6", 5), null);
  assert.equal(itemNumber("7", 7), 7);
});

test("batch items cannot supply a proposal total, ordinary signing dock or approval prompt", () => {
  assert.equal(kindWord(proposal), "Batch");
  assert.equal(actionHeading(proposal), "Review batch items");
  assert.equal(stripAmount(proposal), undefined);
  assert.equal(amountLine(proposal, undefined), undefined);
  for (const status of ["active", "draft", "approved", "cancelled", "executed", "rejected"] as const) {
    const p = { ...proposal, status, stale: false, executableAt: proposal.statusAt };
    assert.equal(needsYou(p, snapshot, creator, proposal.statusAt + 999_999), false);
    assert.equal(dockState(p, snapshot, creator, proposal.statusAt + 999_999).kind, "none");
    assert.equal(executionBlock(p, snapshot), "Batch execution unavailable here");
    assert.ok(!approvalRows(p, snapshot, creator).some(r => r.state === "you"));
  }
});

test("batch progress distinguishes closed, empty and stale approvals from stale votes", () => {
  const part = { executed: 3, size: 7 };
  assert.ok(consistentProgress("approved", part));
  assert.ok(consistentProgress("cancelled", part));
  for (const status of ["active", "draft", "executed", "rejected"] as const) assert.equal(consistentProgress(status, part), false);
  assert.ok(consistentProgress("executed", { executed: 7, size: 7 }));
  assert.ok(!consistentProgress("approved", { executed: 7, size: 7 }));
  assert.equal(outstanding({ status: "approved", stale: true }, part), 4);
  assert.equal(outstanding({ status: "approved", stale: true }, { size: 0, executed: 0 }), null);
  assert.equal(outstanding({ status: "cancelled", stale: false }, part), null);
  assert.equal(outstanding({ status: "active", stale: true }, { executed: 0, size: 7 }), null);
});

test("a new batch identity resets the selected page and errors do not print provider credentials", () => {
  const p = structuredClone(proposal);
  p.read.accounts = [{ address: p.pdas.transaction, dataHash: "a".repeat(64), slot: 88 }];
  const initial = batchIdentity(p);
  p.read.accounts[0]!.slot++;
  assert.equal(batchIdentity(p), initial);
  p.read.accounts[0]!.dataHash = "b".repeat(64);
  assert.notEqual(batchIdentity(p), initial);
  for (const code of ["NOT_FOUND", "ENDPOINT_MISMATCH", "INVALID_DATA", "TIMEOUT"]) {
    assert.doesNotMatch(batchFailure(Object.assign(new Error("test.invalid/secret"), { code })), /secret/);
  }
});
