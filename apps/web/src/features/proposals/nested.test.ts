import assert from "node:assert/strict";
import { test } from "node:test";
import type { NestedVoteReview } from "@opensquadron/squads";
import type { VerifiedRead } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { approvalRule, currentVote, introducedVote, linkedEffect, linkedPath, votePair } from "./nested.ts";

const { snapshot } = createFixtureData();
const vault = snapshot.vaults[0]!.address;
const targetKey = snapshot.members[0]!.key;
const evidence: VerifiedRead = { endpoints: ["https://one.invalid/", "https://two.invalid/review"], match: true,
  accounts: [{ address: vault, dataHash: "e".repeat(64), slot: snapshot.slot }] };
function example(): NestedVoteReview {
  const source: NestedVoteReview["source"] = {
    multisig: snapshot.multisig, index: "1", kind: "vault", status: "approved", stale: false, threshold: snapshot.threshold,
    rejectCutoff: 1, approved: [snapshot.members[1]!.key, snapshot.members[2]!.key], rejected: [], cancelled: [],
    vaultIndex: 0, timeLockSec: snapshot.timeLockSec, voters: snapshot.members.filter(m => m.vote).length, retainedCancellations: 0,
  };
  return {
    source, target: { ...source, multisig: targetKey, index: "9007199254740993", status: "active", threshold: 2,
      approved: [snapshot.members[1]!.key], timeLockSec: 120 },
    vote: { choice: "approve", vault, proposal: snapshot.members[2]!.key, multisig: targetKey },
    membership: "voter", read: structuredClone(evidence),
  };
}

test("the transport uses the configured pair in observation order, never a URL provided by an instruction", () => {
  const pair = { ok: true, pair: ["https://one.invalid", "https://two.invalid/review"] } as const;
  assert.deepEqual(votePair(pair, evidence), evidence.endpoints);
  assert.deepEqual(votePair(pair, { ...evidence, endpoints: [evidence.endpoints[1], evidence.endpoints[0]] }), [...evidence.endpoints].reverse());
  assert.equal(votePair(pair, { ...evidence, endpoints: ["https://one.invalid/", "https://two.invalid/new"] }), null);
  assert.equal(votePair(pair, { ...evidence, match: false }), null);
  assert.equal(votePair({ ok: false, pair: [pair.pair[0], null], problem: "secondMissing" }, evidence), null);
});

test("a changed member view or newer observation invalidates the linked explanation", () => {
  const result = example();
  assert.ok(currentVote(result, snapshot));
  assert.ok(!currentVote(result, { ...snapshot, members: [] }));
  assert.ok(!currentVote(result, { ...snapshot, vaults: [{ index: 0, address: targetKey }] }));
  assert.ok(!currentVote(result, { ...snapshot, threshold: snapshot.threshold + 1 }));
  assert.ok(!currentVote(result, { ...snapshot, timeLockSec: snapshot.timeLockSec + 1 }));
  assert.ok(!currentVote(result, { ...snapshot, slot: snapshot.slot + 1 }));
});

test("a read-only target uses its full on-chain index and independent lock, even if the same member is eligible", () => {
  const x = example();
  assert.equal(linkedPath(x, "mainnet-beta"), `/s/${targetKey}/proposals/9007199254740993?review=nested&network=mainnet-beta`);
  assert.match(introducedVote(x), /Vault 0 to cast one vote to approve/);
  assert.match(approvalRule(x.target), /1 of 2 approvals · 2 min wait after approval/);
  assert.match(linkedEffect(x), /start this separate wait/);
  x.target.approved = [];
  assert.match(linkedEffect(x), /More approvals/);
  x.target.rejected = [vault];
  assert.match(linkedEffect(x), /replace the vault’s rejection/);
  x.target.stale = true;
  assert.match(linkedEffect(x), /closed/);
  assert.match(approvalRule(x.target), /recorded.*Current threshold/);
  x.source.status = "executed";
  assert.match(introducedVote(x), /cast one vote/);
  assert.doesNotMatch(linkedEffect(x), /would/);
  x.source.status = "rejected";
  assert.match(introducedVote(x), /no longer/);
});

test("an old decision retains its votes, without applying the current threshold or delay to it", () => {
  const { target } = example();
  for (const stale of [false, true]) for (const kind of ["config", "vault"] as const) {
    for (const status of ["executed", "rejected", "cancelled"] as const) {
      const record = { ...target, kind, status, stale, rejected: [vault], cancelled: [vault] };
      const words = approvalRule(record);
      assert.equal(words, "Recorded votes · 1 to approve, 1 to reject, 1 to cancel");
      assert.equal(approvalRule({ ...record, threshold: 9, timeLockSec: 0 }), words);
    }
  }
  assert.match(approvalRule({ ...target, stale: true, status: "approved" }), /Current threshold 2 · 2 min wait/);
});

test("rejections replace an approval and use their own cutoff, never a double vote", () => {
  const x = example();
  x.vote.choice = "reject";
  x.target.approved = [vault];
  assert.match(linkedEffect(x), /replace the vault’s approval.*0 of 1 votes to reject/);
  x.target.rejected = [vault];
  x.target.approved = [];
  assert.match(linkedEffect(x), /cannot vote twice/);
  x.membership = "absent";
  assert.match(linkedEffect(x), /not a member/);
  x.membership = "nonvoter";
  assert.match(linkedEffect(x), /without voting rights/);
});

test("cancellation counts use current members and threshold, including after old approvals become stale", () => {
  const x = example();
  x.vote.choice = "cancelV2";
  assert.match(linkedEffect(x), /Only an approved/);
  x.target.status = "approved";
  x.target.stale = true;
  x.target.cancelled = [targetKey];
  assert.match(linkedEffect(x), /0 of 2 votes to cancel.*does not pause/);
  x.target.retainedCancellations = 1;
  assert.match(linkedEffect(x), /1 of 2 votes to cancel.*would cancel/);
  x.vote.choice = "cancel";
  x.target.cancelled = [vault];
  assert.match(linkedEffect(x), /already voted/);
});
