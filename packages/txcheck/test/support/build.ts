/**
 * Test transactions built with the independent program client (@sqds/multisig 2.1.4) and web3.js,
 * never with this package's own encoders. Keys come from fixed seeds and exist only in tests.
 */
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { AddressLookupTableAccount } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import type { PreparedTx, PreparedTxPurpose } from "@opensquadron/contracts";
import { squadsInstructionName, SQUADS_PROGRAM_ID } from "../../src/index.ts";

export const BLOCKHASH = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA";

export function key(seed: number): PublicKey {
  return Keypair.fromSeed(new Uint8Array(32).fill(seed)).publicKey;
}

export const member = key(1);
export const agent = key(2);
export const other = key(3);
export const recipient = key(4);
export const createKey = key(5);
export const preludeProgram = key(6);
export const oracle = key(7);
export const MULTISIG = multisig.getMultisigPda({ createKey })[0];
export const INDEX = 7n;
export const VAULT = multisig.getVaultPda({ multisigPda: MULTISIG, index: 0 })[0];

export interface BuildOptions {
  purpose: PreparedTxPurpose;
  instructions: TransactionInstruction[];
  payer?: PublicKey;
  multisig?: PublicKey;
  transactionIndex?: bigint | null;
  legacy?: boolean;
  lookups?: AddressLookupTableAccount[];
  computeUnitLimit?: number;
  preludePrograms?: PublicKey[];
}

export function bytesOf(p: PreparedTx): Uint8Array {
  return Uint8Array.from(Buffer.from(p.txB64, "base64"));
}

export function withBytes(p: PreparedTx, bytes: Uint8Array): PreparedTx {
  return { ...p, txB64: Buffer.from(bytes).toString("base64") };
}

export function build(o: BuildOptions): PreparedTx {
  const payer = o.payer ?? member;
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: o.instructions });
  const compiled = o.legacy ? message.compileToLegacyMessage() : message.compileToV0Message(o.lookups ?? []);
  const tx = new VersionedTransaction(compiled);
  const keys = compiled.staticAccountKeys;
  const squadsInstructions: string[] = [];
  for (const ix of o.instructions) {
    if (ix.programId.toBase58() === SQUADS_PROGRAM_ID) squadsInstructions.push(squadsInstructionName(ix.data) ?? "unknown");
  }
  const p: PreparedTx = {
    txB64: Buffer.from(tx.serialize()).toString("base64"),
    purpose: o.purpose,
    multisig: (o.multisig ?? MULTISIG).toBase58(),
    feePayer: payer.toBase58(),
    requiredSigners: keys.slice(0, compiled.header.numRequiredSignatures).map((k) => k.toBase58()),
    squadsInstructions,
    preludePrograms: (o.preludePrograms ?? []).map((k) => k.toBase58()),
    computeUnitLimit: o.computeUnitLimit ?? 0,
    lastValidBlockHeight: 1000,
  };
  const idx = o.transactionIndex === undefined ? INDEX : o.transactionIndex;
  if (idx !== null) p.transactionIndex = idx.toString();
  return p;
}

/** A SOL transfer from vault 0, wrapped as the inner message of a vault transaction. */
export function innerTransfer(from: PublicKey = VAULT): TransactionMessage {
  return new TransactionMessage({
    payerKey: VAULT,
    recentBlockhash: BLOCKHASH,
    instructions: [SystemProgram.transfer({ fromPubkey: from, toPubkey: recipient, lamports: 1_000_000 })],
  });
}

export function vaultCreate(creator: PublicKey, opts: { index?: bigint; message?: TransactionMessage; ephemeralSigners?: number } = {}): TransactionInstruction {
  return multisig.instructions.vaultTransactionCreate({
    multisigPda: MULTISIG,
    transactionIndex: opts.index ?? INDEX,
    creator,
    rentPayer: creator,
    vaultIndex: 0,
    ephemeralSigners: opts.ephemeralSigners ?? 0,
    transactionMessage: opts.message ?? innerTransfer(),
    memo: "agent:run-1",
  });
}

export function proposalCreate(creator: PublicKey, index: bigint = INDEX): TransactionInstruction {
  return multisig.instructions.proposalCreate({ multisigPda: MULTISIG, creator, rentPayer: creator, transactionIndex: index });
}

export function approve(who: PublicKey, index: bigint = INDEX): TransactionInstruction {
  return multisig.instructions.proposalApprove({ multisigPda: MULTISIG, transactionIndex: index, member: who });
}

export function configCreate(creator: PublicKey): TransactionInstruction {
  return multisig.instructions.configTransactionCreate({
    multisigPda: MULTISIG,
    transactionIndex: INDEX,
    creator,
    rentPayer: creator,
    actions: [{ __kind: "AddMember", newMember: { key: other, permissions: multisig.types.Permissions.all() } }],
  });
}

export function execute(who: PublicKey, remaining: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]): TransactionInstruction {
  const [transaction] = multisig.getTransactionPda({ multisigPda: MULTISIG, index: INDEX });
  const [proposal] = multisig.getProposalPda({ multisigPda: MULTISIG, transactionIndex: INDEX });
  return multisig.generated.createVaultTransactionExecuteInstruction({
    multisig: MULTISIG,
    proposal,
    transaction,
    member: who,
    anchorRemainingAccounts: remaining,
  });
}

export const EXECUTE_REMAINING = [
  { pubkey: VAULT, isSigner: false, isWritable: true },
  { pubkey: recipient, isSigner: false, isWritable: true },
  { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
];

export function preludeIx(accounts: PublicKey[] = [oracle]): TransactionInstruction {
  return new TransactionInstruction({
    programId: preludeProgram,
    keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    data: Buffer.from([9]),
  });
}

export function cuLimit(units: number): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

export function cuPrice(microLamports: number | bigint): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
}

export { multisig };
