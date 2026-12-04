import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { TransactionInstruction } from "@solana/web3.js";
import * as sdk from "@sqds/multisig";
import type { PreparedTx } from "@opensquadron/contracts";
import { makeSvm, setupMultisig } from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";

// Mutation target: flip exactly Vote (2) while preserving Initiate (1).
const agentPermissionMask = 1;

export function localSquad() {
  const svm = makeSvm({ programs: [sdk.PROGRAM_ID] });
  const human = Keypair.generate();
  const agent = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  svm.airdrop(agent.publicKey, 5_000_000_000n);
  const squad = setupMultisig(svm, { member: human, threshold: 1, members: [
    { key: human.publicKey, permissions: sdk.types.Permissions.all() },
    { key: agent.publicKey, permissions: { mask: agentPermissionMask } },
  ] });
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const inner = [SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: recipient, lamports: 1n })];
  return { svm, squad, human, agent, inner };
}

/** Independent SDK bytes; no application builder or verifier supplies the declarations. */
export function prepared(
  svm: Svm, squad: TestMultisig, signer: Keypair, instructions: TransactionInstruction[],
  names: string[], purpose: PreparedTx["purpose"], index: bigint,
): PreparedTx {
  const message = new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: svm.latestBlockhash(), instructions }).compileToV0Message();
  return { txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"), purpose,
    multisig: squad.multisigPda.toBase58(), feePayer: signer.publicKey.toBase58(),
    requiredSigners: [signer.publicKey.toBase58()], squadsInstructions: names, preludePrograms: [],
    transactionIndex: index.toString(), computeUnitLimit: 0, lastValidBlockHeight: 1_000 };
}
