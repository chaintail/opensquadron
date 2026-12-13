import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { limitLedger } from "./limitLedger.ts";

test("the restricted grant and its removal both need two approvals and the entire 60 second wait", async () => {
  const chain = await startRehearsalChain();
  try {
    const ledger = limitLedger(chain);
    const publicSeed = new PublicKey(randomBytes(32));
    const { svm } = chain;
    for (const change of ["add", "remove"] as const) {
      for (const step of ["create", "first", "second", "execute"] as const) {
        const signer = step === "first" || step === "create" ? chain.voter1 : chain.voter2;
        const make = () => new VersionedTransaction(ledger.expected(change, step, publicSeed));
        if (step === "execute") {
          chain.advanceClock({ secs: 58n, slots: 145n });
          const early = make();
          early.sign([signer]);
          const sim = svm.inner.simulateVersionedTransaction(early.serialize());
          assert("err" in sim);
          assert.match(sim.meta().logs().join(" "), /TimeLockNotReleased|0x1785/);
          ledger.check(change, "second");
          chain.advanceClock({ secs: 1n, slots: 2n });
        }
        const tx = make();
        const wire = () => Buffer.from(tx.serialize()).toString("base64");
        if (step === "execute") {
          const missingHeap = make();
          missingHeap.message.compiledInstructions.splice(2, 1);
          assert.throws(() => ledger.inspect(change, step, Buffer.from(missingHeap.serialize()).toString("base64")), /Unexpected limit/);
        }
        if (step === "create" && change === "add") {
          const wrong = make();
          const data = wrong.message.compiledInstructions[2]!.data;
          const offset = Buffer.from(data).indexOf(chain.recipient.toBuffer());
          assert(offset > 0);
          data.set(chain.voter1.publicKey.toBytes(), offset);
          assert.throws(() => ledger.inspect(change, step, Buffer.from(wrong.serialize()).toString("base64")), /Unexpected limit/);
        }
        const check = ledger.inspect(change, step, wire());
        assert.throws(() => check(wire()));
        tx.sign([signer]);
        check(wire());
        const sent = svm.sendTransaction(tx);
        assert(!("err" in sent), "Local limit operation failed at " + change + " " + step);
        chain.advanceClock({ secs: 1n, slots: 1n });
        ledger.check(change, step);
      }
    }
  } finally {
    await chain.close();
  }
});
