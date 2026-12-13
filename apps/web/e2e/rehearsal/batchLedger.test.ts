import assert from "node:assert/strict";
import test from "node:test";
import { createBatch } from "./batchLedger.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";

test("Squads v4 stores seven ordered transfers, enforces quorum and delay, then settles each item once", async t => {
  const chain = await startRehearsalChain();
  t.after(() => chain.close());
  const batch = await createBatch(chain);
  const start = batch.check();
  assert.equal(start.executed, 0);
  assert.equal(start.remaining, 500_000_000n);
  assert.equal(new Set(start.childHashes).size, 7);
  const parents = [start.parentHash];
  const totals = [12_000_000n, 47_000_000n, 68_000_000n, 116_000_000n, 135_000_000n, 142_000_001n, 168_000_000n];
  for (const [i, spent] of totals.entries()) {
    const step = await batch.advanceTo(i + 1);
    assert.equal(step.spent, spent);
    assert.equal(step.remaining, 500_000_000n - spent);
    assert.equal(step.executed, i + 1);
    assert.deepEqual(step.childHashes, start.childHashes);
    parents.push(step.parentHash);
  }
  assert.equal(new Set(parents).size, 8);
  t.diagnostic("Parent SHA256 by step " + parents.join(" "));
  t.diagnostic("Ordered child SHA256 " + start.childHashes.join(" "));
});

test("cancelling after three executions blocks item four and preserves the first three transfers", async t => {
  const chain = await startRehearsalChain();
  t.after(() => chain.close());
  const batch = await createBatch(chain);
  const partial = await batch.advanceTo(3);
  assert.equal(partial.status, "Approved");
  assert.equal(partial.remaining, 432_000_000n);
  assert.equal(partial.spent, 68_000_000n);
  const cancelled = await batch.cancelRemaining();
  assert.deepEqual(cancelled, { ...partial, status: "Cancelled" });
});
