import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import type { Keypair } from "@solana/web3.js";
import { SolanaRpc } from "@opensquadron/solana";
import { prepareBatchStopVote } from "@opensquadron/squads";
import { verifyPrepared } from "@opensquadron/txcheck";
import { advance } from "@opensquadron/testkit";
import { createBatch } from "./batchLedger.ts";
import { voteProof, type StopAction } from "./batchVote.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";

for (const action of ["reject", "cancel"] as const) {
  test("two paired reads, exact negative intent and local execution for batch " + action, async t => {
    const chain = await startRehearsalChain();
    t.after(() => chain.close());
    const { svm, voter1, voter2 } = chain;
    assert.deepEqual(chain.endpoints.map(e => new URL(e).hostname), ["127.0.0.1", "localhost"]);
    const rpc = new SolanaRpc([...chain.endpoints], { retries: 0, batchSize: 1 });
    const batch = await createBatch(chain, action === "reject" ? "active" : "approved");
    if (action === "cancel") await batch.advanceTo(3);
    const keys = [chain.multisig, batch.proposal.toBase58(), batch.parent.toBase58()];
    const args = async (wallet: Keypair, vote: StopAction = action) => ({
      multisig: chain.multisig, index: batch.idx.toString(), member: wallet.publicKey.toBase58(), vote,
      reviewed: (await rpc.readVerified(keys)).read,
    });

    const prepare = async (wallet: Keypair) => {
      const proof = voteProof(chain, batch, wallet.publicKey, action);
      const input = await args(wallet);
      const prepared = await prepareBatchStopVote(rpc, input);
      const account = { transactionAccount: proof.transactionAccount };
      assert(verifyPrepared(prepared, input.member, proof.intent, account).ok);
      proof.inspect(prepared.txB64);
      for (const other of ["approve", "approveAndExecute", "execute"] as const) {
        assert(!verifyPrepared(prepared, input.member, { ...proof.intent, action: other }, account).ok);
      }
      assert(!verifyPrepared(prepared, input.member, { ...proof.intent, vaultIndex: 1 }, account).ok);
      assert(!verifyPrepared(prepared, chain.agent.publicKey.toBase58(), proof.intent, account).ok);
      return { prepared, input, proof };
    };
    const cast = async (wallet: Keypair) => {
      const { prepared, proof } = await prepare(wallet);
      const tx = VersionedTransaction.deserialize(Buffer.from(prepared.txB64, "base64"));
      const before = svm.getAccount(wallet.publicKey)!.lamports;
      const rent = svm.getAccount(batch.proposal)!.lamports;
      tx.sign([wallet]);
      proof.inspect(Buffer.from(tx.serialize()).toString("base64"), true);
      assert(!("err" in svm.sendTransaction(tx)), "Local batch vote failed");
      assert.equal(before - svm.getAccount(wallet.publicKey)!.lamports, 5_500n);
      assert.equal(svm.getAccount(batch.proposal)!.lamports, rent);
      advance(svm);
      return batch.checkLandedVote(action);
    };

    await assert.rejects(prepareBatchStopVote(rpc, await args(chain.agent)));
    const initial = await args(voter1);
    chain.setSecondaryTamper(keys[2]!);
    await assert.rejects(prepareBatchStopVote(rpc, initial));
    chain.setSecondaryTamper(null);
    if (action === "cancel") {
      const { prepared, input, proof } = await prepare(voter1);
      const fourth = (await batch.prepareConcurrentExecution())();
      assert.equal(fourth.executed, 4);
      assert.equal(fourth.remaining, 384_000_000n);
      const newer = svm.getAccount(batch.parent)!.data;
      assert(!verifyPrepared(prepared, input.member, proof.intent, { transactionAccount: newer }).ok);
      await assert.rejects(prepareBatchStopVote(rpc, input), /changed/);
      const first = await cast(voter1);
      assert.equal(first.status, "Approved");
      await assert.rejects(prepareBatchStopVote(rpc, await args(voter1)));
      const second = await cast(voter2);
      assert.deepEqual(second, { ...fourth, status: "Cancelled" });
    } else {
      const active = batch.check();
      assert.equal(active.executed, 0);
      const result = await cast(voter1);
      assert.deepEqual(result, { ...active, status: "Rejected" });
      await assert.rejects(prepareBatchStopVote(rpc, await args(voter2)));
    }
    assert(chain.requestCounts.primary && chain.requestCounts.secondary);
  });
}
