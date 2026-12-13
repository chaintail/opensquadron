import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { requestLedger } from "./requestLedger.ts";

test("one lamport and a one-micro-unit USDC fraction arrive at the second vault only as proposals or simulations", async () => {
  const chain = await startRehearsalChain();
  try {
    const run = requestLedger(chain);
    const { ledger, requester } = run;
    const simulation = (lamports: bigint) => {
      const message = new TransactionMessage({
        payerKey: chain.voter1.publicKey, recentBlockhash: chain.svm.latestBlockhash(),
        instructions: [SystemProgram.transfer({
          fromPubkey: chain.squad.vaultPda, toPubkey: requester.vaultPda, lamports,
        })],
      }).compileToV0Message();
      return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
    };
    assert(run.matchesSimulation(simulation(1n), "SOL"));
    assert(!run.matchesSimulation(simulation(2n), "SOL"));
    assert(!run.matchesSimulation(simulation(1n), "USDC"));
    const tx = new VersionedTransaction(ledger.expected);
    const wire = () => Buffer.from(tx.serialize()).toString("base64");
    run.check(false);
    ledger.inspect(wire());
    tx.sign([chain.voter1]);
    ledger.inspect(wire(), true);
    assert(!("err" in chain.svm.sendTransaction(tx)));
    run.check(true);
  } finally {
    await chain.close();
  }
});
