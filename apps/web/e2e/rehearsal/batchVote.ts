/** Independent allow-list for the rehearsal voter. Only the Node test controller sees the key. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { PublicKey } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import type { SignIntent } from "@opensquadron/contracts";
import type { BatchLedger } from "./batchLedger.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

export type StopAction = "cancel" | "reject";
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function voteProof(chain: RehearsalChainFixture, batch: BatchLedger, member: PublicKey, action: StopAction) {
  const transactionAccount = chain.svm.getAccount(batch.parent)!.data;
  const intent: SignIntent = {
    action, multisig: chain.multisig, transactionIndex: batch.idx.toString(), vaultIndex: 0,
    payloadHash: digest(transactionAccount),
  };
  const vote = action === "cancel" ? sqds.instructions.proposalCancelV2 : sqds.instructions.proposalReject;
  // Independently reconstruct the *entire* expected message from the known sandbox, including the
  // compute floor and fee for these small votes. The browser supplies none of the expected inputs.
  const expected = new TransactionMessage({
    payerKey: member, recentBlockhash: chain.svm.latestBlockhash(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 50_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000n }),
      vote({ multisigPda: chain.squad.multisigPda, transactionIndex: batch.idx, member }),
    ],
  }).compileToV0Message().serialize();
  function inspect(base64: string, signed = false) {
    const bytes = Buffer.from(base64, "base64");
    const tx = VersionedTransaction.deserialize(bytes);
    assert(bytes.equals(tx.serialize()) && bytes.toString("base64") === base64, "Noncanonical vote");
    assert(Buffer.from(expected).equals(tx.message.serialize()), "Unexpected batch vote message");
    assert.equal(tx.signatures.length, 1);
    const signature = tx.signatures[0]!;
    if (signed) assert(ed25519.verify(signature, expected, member.toBytes(), { zip215: false }), "Invalid member signature");
    else assert(signature.every(b => b === 0), "Expected unsigned handoff");
    return digest(bytes);
  }
  return { transactionAccount, intent, inspect };
}
