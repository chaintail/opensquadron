import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createLookupRunBudget } from "@opensquadron/agent";
import { encodeBase58 } from "../../core/base58.ts";
import { cancel, execute, inspect, member, packet, payer, reject, squad } from "./tests/outcome-receipt.ts";

test("v1 execute requires two matching receipts and returns the first signature even with a different member", async () => {
  const wire = packet(execute, { readOnlyMember: true, memoBytes: 4096 - packet().length - 4 });
  assert.equal(wire.length, 4096);
  const { result, sig, reads } = await inspect(wire);
  assert.deepEqual(result, { status: "executed", executeSig: sig, callsUsed: 4, signaturesScanned: 1 });
  assert.deepEqual(reads.map(r => r.secondary), [false, true]);
  const optional = await inspect(packet(), { primary: { version: undefined }, secondary: { version: undefined } });
  assert.equal(optional.result.status, "executed");
});

test("v1 cancel, cancel_v2 and reject honor the vote signer, system program and optional memo", async () => {
  for (const name of [cancel, "proposal_cancel", reject]) {
    for (const args of [[0], [1, 2, 0, 0, 0, 65, 66]]) {
      const { result, reads } = await inspect(packet(name, { args }));
      assert.equal(result.status, name === reject ? "rejected" : "cancelled");
      assert.equal(reads.length, 2);
    }
    const wrong = await inspect(packet(name), { hint: { voteSigners: [payer] } });
    assert.equal(wrong.result.status, "not-found");
    assert.equal(wrong.reads.length, 1);
  }
  for (const invalid of [
    packet(cancel, { wrongSystem: true }), packet(cancel, { readOnlyMember: true }),
    packet(reject, { readOnlyProposal: true }), packet(reject, { args: [] }),
    packet(reject, { args: [1, 2, 0, 0, 0, 254, 255] }), packet(cancel, { args: [1, 3, 0, 0, 0, 65] }),
    packet(reject, { args: [0, 1] }),
  ]) assert.equal((await inspect(invalid)).result.status, "not-found");
});

test("a matching vote cannot turn an unauthorized execution in the same message into a verified execute", async () => {
  const receipt = packet(execute, { extraVote: true });
  const { result } = await inspect(receipt, { hint: { executeSigners: [payer], voteSigners: [payer] } });
  assert.equal(result.status, "rejected");
});

test("unrelated v1 activity and unauthorized signers consume no secondary transaction or table reads", async () => {
  for (const wire of [
    packet("vault_transaction_accounts_close"), packet("proposal_approve"),
    packet(execute, { index: 8n }), packet(execute, { signer: 3 }),
    packet(execute, { signer: 0 }), packet(execute, { args: [1] }),
  ]) {
    const { result, reads } = await inspect(wire);
    assert.equal(result.status, "not-found");
    assert.deepEqual(reads.map(r => r.secondary), [false]);
  }
  assert.equal((await inspect(packet(execute, { readOnlyProposal: true }))).result.status, "not-found");
  assert.equal((await inspect(packet(), { primary: { meta: { err: "failed" } } })).result.status, "not-found");
  assert.equal((await inspect(packet(), { listedSlot: 899 })).reads.length, 0);
});

test("malformed or inconsistent v1 evidence never resolves or advances past a candidate", async () => {
  const tx = packet();
  const other = packet("proposal_approve");
  const damaged = Buffer.from(tx);
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  for (const mismatch of [
    { primary: { version: 0 } }, { secondary: { version: "legacy" } },
    { primary: { version: 2 } }, { secondary: { version: "1" } }, { secondary: { version: null } },
    { secondary: { slot: 901 } }, { listedSlot: 901 }, { id: 2 },
    { primary: { meta: null } }, { secondary: { meta: { err: "failed" } } },
    { secondary: { meta: { err: null, status: { Err: "failed" } } } },
    { secondary: { meta: { err: null, loadedAddresses: { writable: [squad], readonly: [] } } } },
    { primary: { meta: { err: null, loadedAddresses: { writable: [], readonly: [squad] } } } },
    { primary: { transaction: [tx.toString("base64") + "!", "base64"] } },
    { secondary: { transaction: [other.toString("base64"), "base64"] } },
    { secondary: { transaction: [damaged.toString("base64"), "base64"] } },
    { signature: encodeBase58(tx.subarray(-64)) },
  ]) {
    const { result } = await inspect(tx, mismatch);
    assert.equal(result.status, "unfinished");
    assert.equal(result.transientError, true);
    assert.equal(result.cursor.proposal.primaryBefore, undefined);
    assert.equal(result.cursor.proposal.secondaryBefore, undefined);
  }
});

test("matching wire bytes do not rescue a wrong signer, a modified message or zero v1 compute limits", async () => {
  for (const name of [execute, reject, cancel]) {
    for (const pos of [8, -128, -1]) {
      const damaged = packet(name);
      const i = pos < 0 ? damaged.length + pos : pos;
      damaged[i] = damaged[i]! ^ 1;
      const { result } = await inspect(damaged);
      assert.equal(result.status, "unfinished");
      assert.match(result.reason, /signatures did not verify/);
    }
    assert.equal((await inspect(packet(name, { zeroLimit: true }))).result.status, "unfinished");
  }
});

test("v1 compares every fee byte above the safe integer limit without discarding the original signatures", async () => {
  const tx = packet(execute, { priorityFee: 9007199254740993n });
  assert.equal((await inspect(tx)).result.status, "executed");
  const other = Buffer.from(tx);
  other.writeBigUInt64LE(9007199254740992n, 42 + 32 * 8);
  const mismatch = await inspect(tx, { secondary: { transaction: [other.toString("base64"), "base64"] } });
  assert.equal(mismatch.result.status, "unfinished");
  assert.match(mismatch.result.reason, /disagreed on candidate transaction bytes/);
});

test("an explicit empty member list is different from unknown stale membership", async () => {
  for (const action of [execute, reject, cancel]) {
    const { result, reads } = await inspect(packet(action), { hint: { executeSigners: [], voteSigners: [] } });
    assert.equal(result.status, "not-found");
    assert.equal(reads.length, 1);
  }
});

test("an exhausted proposal slice can resume the same v1 candidate with an intact cursor", async () => {
  const tx = packet();
  const budget = createLookupRunBudget(6);
  const first = await inspect(tx, { hint: { budget } });
  assert.equal(first.result.status, "unfinished");
  assert.equal(first.reads.length, 1);
  assert.equal(first.result.cursor.proposal.primaryBefore, undefined);
  assert(budget.usedCalls <= 6);
  const later = await inspect(tx, { hint: { cursor: first.result.cursor, executeSigners: [member] } });
  assert.equal(later.result.status, "executed");
  assert.equal(later.result.executeSig, first.sig);
});
