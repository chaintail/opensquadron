import assert from "node:assert/strict";
import { test } from "node:test";
import type { NestedVoteReview } from "@opensquadron/squads";
import type { VerifiedRead } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { currentVote, votePair } from "./nested.ts";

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

