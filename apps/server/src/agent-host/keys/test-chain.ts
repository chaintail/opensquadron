/**
 * Test-only local chain for the key service tests: a Squads multisig in the testkit SVM with the agent
 * key as an Initiate-only member, read through a local two-reader RPC. Never imported by `index.ts`.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { AccountInfo, Address, InnerPlan, PreparedTx, PreparedTxPurpose, Rpc, SignIntent } from "@opensquadron/contracts";
import { createSquadsWriteBuilders } from "@opensquadron/squads";
import { SQUADS_PROGRAM_ID, squadsInstructionName } from "@opensquadron/txcheck";
import { advance, makeSvm, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";

export function localRpc(svm: Svm): Rpc {
  const account = (address: string): AccountInfo | null => {
    const a = svm.getAccount(new PublicKey(address));
    return a
      ? { address, owner: a.owner.toBase58(), lamports: a.lamports.toString(), executable: a.executable, dataB64: a.data.toString("base64"), slot: Number(svm.getClock().slot) }
      : null;
  };
  const unavailable = async (): Promise<never> => {
    throw new Error("The local chain serves verified reads and simulation only");
  };
  return {
    endpoint: "local:first",
    getAccount: unavailable,
    getAccounts: unavailable,
    getProgramAccounts: unavailable,
    send: unavailable,
    getSignatureStatuses: unavailable,
    readVerified: async (addresses) => {
      const first = addresses.map(account);
      const second = addresses.map(account);
      assert.deepEqual(first, second);
      return {
        accounts: first,
        read: {
          match: true,
          endpoints: ["local:first", "local:second"],
          accounts: first.flatMap((a) => (a ? [{ address: a.address, slot: a.slot, dataHash: createHash("sha256").update(Buffer.from([1])).update(Buffer.from(a.dataB64, "base64")).digest("hex") }] : [])),
        },
      };
    },
    getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 999_999_999, slot: Number(svm.getClock().slot) }),
    async simulate(txB64) {
      svm.inner.setSigverify(false);
      try {
        const result = svm.inner.simulateVersionedTransaction(Buffer.from(txB64, "base64"));
        const meta = result.meta();
        return { err: "err" in result ? result.toString() : null, logs: meta.logs(), unitsConsumed: Number(meta.computeUnitsConsumed()), slot: Number(svm.getClock().slot) };
      } finally {
        svm.inner.setSigverify(true);
      }
    },
  };
}

export interface AgentChain {
  svm: Svm;
  squad: TestMultisig;
  multisig: Address;
  agent: PublicKey;
  /** One proposal.create transaction by the agent: a vault transfer of 1,000,000 lamports. */
  proposal(): Promise<PreparedTx>;
  /** What the agent chose for `proposal()`: a vault.create of that transfer at `index` (the first proposal is 1). */
  shown(index?: bigint): SignIntent;
  /** A proposal_approve by the agent on `index`. */
  forgedVote(index: bigint, purpose?: PreparedTxPurpose): PreparedTx;
  /** A config_transaction_create plus proposal_create by the agent, adding a member with every permission. */
  configCreate(index: bigint): PreparedTx;
  /** Sends signed bytes to the local chain; returns null on success or the failure text. */
  send(txB64: string): string | null;
  /** The status of proposal `index`, or null when it does not exist. */
  proposalStatus(index: bigint): string | null;
}

/** A squadron address that does not exist yet, and the create key that will make it. */
export function futureSquadron(): { createKey: Keypair; multisig: Address } {
  const createKey = Keypair.generate();
  return { createKey, multisig: multisig.getMultisigPda({ createKey: createKey.publicKey })[0].toBase58() };
}

/** A 1-of-2 squadron: a human member with every permission and `agent` with Initiate only. */
export function agentChain(createKey: Keypair, agentAddress: Address): AgentChain {
  const svm = makeSvm();
  const agent = new PublicKey(agentAddress);
  const human = Keypair.generate();
  const squad = setupMultisig(svm, {
    member: human,
    createKey,
    members: [
      { key: human.publicKey, permissions: multisig.types.Permissions.all() },
      { key: agent, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(agent, 1_000_000_000n);
  svm.airdrop(squad.vaultPda, 1_000_000_000n);
  const multisigPda = squad.multisigPda;
  const builders = createSquadsWriteBuilders(localRpc(svm));
  const recipient = Keypair.generate().publicKey;
  const transfer = new TransactionInstruction({
    programId: PublicKey.default,
    data: systemTransferData(1_000_000n),
    keys: [
      { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: true },
    ],
  });

  const prepared = (purpose: PreparedTxPurpose, instructions: TransactionInstruction[], index: bigint): PreparedTx => {
    const message = new TransactionMessage({ payerKey: agent, recentBlockhash: svm.latestBlockhash(), instructions }).compileToV0Message();
    return {
      txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString("base64"),
      purpose,
      multisig: multisigPda.toBase58(),
      transactionIndex: index.toString(),
      feePayer: agent.toBase58(),
      requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map((k) => k.toBase58()),
      squadsInstructions: instructions.filter((ix) => ix.programId.toBase58() === SQUADS_PROGRAM_ID).map((ix) => squadsInstructionName(ix.data) ?? "unknown"),
      preludePrograms: [],
      computeUnitLimit: 0,
      lastValidBlockHeight: 999_999_999,
    };
  };

  return {
    svm,
    squad,
    multisig: multisigPda.toBase58(),
    agent,
    async proposal() {
      const plan: InnerPlan = {
        vaultIndex: 0,
        instructions: [{ programId: transfer.programId.toBase58(), dataB64: transfer.data.toString("base64"), keys: transfer.keys.map((k) => ({ ...k, pubkey: k.pubkey.toBase58() })) }],
        lookupTables: [],
        ephemeralSigners: 0,
        actions: [],
      };
      const txs = await builders.createProposal({ multisig: multisigPda.toBase58(), creator: agent.toBase58(), alsoApprove: false, plan });
      assert.equal(txs.length, 1);
      return txs[0]!;
    },
    shown(index = 1n) {
      const inner = new TransactionMessage({ payerKey: squad.vaultPda, recentBlockhash: svm.latestBlockhash(), instructions: [transfer] });
      const payload = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message: inner, addressLookupTableAccounts: [], vaultPda: squad.vaultPda });
      return {
        action: "vault.create",
        multisig: multisigPda.toBase58(),
        vaultIndex: 0,
        transactionIndex: index.toString(),
        payloadHash: createHash("sha256").update(payload).digest("hex"),
      };
    },
    forgedVote(index, purpose = "proposal.vote") {
      return prepared(purpose, [multisig.instructions.proposalApprove({ multisigPda, transactionIndex: index, member: agent })], index);
    },
    configCreate(index) {
      return prepared(
        "proposal.create",
        [
          multisig.instructions.configTransactionCreate({
            multisigPda, transactionIndex: index, creator: agent, rentPayer: agent,
            actions: [{ __kind: "AddMember", newMember: { key: Keypair.generate().publicKey, permissions: multisig.types.Permissions.all() } }],
          }),
          multisig.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator: agent, rentPayer: agent }),
        ],
        index,
      );
    },
    send(txB64) {
      const result = svm.sendTransaction(VersionedTransaction.deserialize(Buffer.from(txB64, "base64")));
      advance(svm);
      return "err" in result ? result.toString() : null;
    },
    proposalStatus(index) {
      const [pda] = multisig.getProposalPda({ multisigPda, transactionIndex: index });
      const account = svm.getAccount(pda);
      return account ? multisig.accounts.Proposal.deserialize(account.data)[0].status.__kind : null;
    },
  };
}
