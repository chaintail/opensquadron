import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { sourceLedger } from "./sourceLedger.ts";

test("LiteSVM accepts only the reviewed proposal in this driver and leaves both source accounts unchanged", async () => {
  const chain = await startRehearsalChain();
  try {
    const ledger = sourceLedger(chain);
    const tx = new VersionedTransaction(ledger.expected);
    const wire = () => Buffer.from(tx.serialize()).toString("base64");
    ledger.inspect(wire());
    const changed = VersionedTransaction.deserialize(tx.serialize());
    const keys = changed.message.staticAccountKeys;
    const selected = keys.findIndex(key => key.equals(ledger.source));
    // The inner message is inline instruction data. Changing those bytes must fail before signing.
    assert.equal(selected, -1);
    const instruction = changed.message.compiledInstructions[2]!;
    const bytes = Buffer.from(instruction.data);
    const start = bytes.indexOf(ledger.source.toBuffer());
    assert(start >= 0);
    instruction.data.set(ledger.other.toBytes(), start);
    assert.throws(() => ledger.inspect(Buffer.from(changed.serialize()).toString("base64")), /Unexpected payment/);
    assert.throws(() => ledger.inspect(wire(), true));
    tx.sign([chain.voter1]);
    ledger.inspect(wire(), true);
    assert(!("err" in chain.svm.sendTransaction(tx)), "Local proposal failed");
    ledger.check(true);
  } finally {
    await chain.close();
  }
});
