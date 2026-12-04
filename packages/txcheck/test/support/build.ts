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
import { createHash } from "node:crypto";
import * as multisig from "@sqds/multisig";
import type { PreparedTx, PreparedTxPurpose, SignAction, SignIntent } from "@opensquadron/contracts";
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

// ---- what the person was shown: intents and the evidence the device read ----

/** Lowercase hex SHA-256, from node:crypto. */
export function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The compact vault message of `message`, encoded by the SDK. */
export function messageBytes(message: TransactionMessage = innerTransfer(), tables: AddressLookupTableAccount[] = [], vault: PublicKey = VAULT): Uint8Array {
  return Uint8Array.from(multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: tables, vaultPda: vault }));
}

/** The argument bytes of an instruction without its discriminator and its trailing `None` memo. */
export function argsWithoutMemo(ix: TransactionInstruction): Uint8Array {
  if (ix.data[ix.data.length - 1] !== 0) throw new Error("the instruction carries a memo");
  return Uint8Array.from(ix.data.subarray(8, ix.data.length - 1));
}

/** An intent for `action` over `payload`: vault 0 unless a squadron or config action, and the test index. */
export function intent(
  action: SignAction,
  payload: Uint8Array,
  o: { vaultIndex?: number | null; index?: bigint | null; multisig?: PublicKey } = {},
): SignIntent {
  const configLike = action === "squadron.create" || action.startsWith("config.");
  const vaultIndex = o.vaultIndex !== undefined ? o.vaultIndex : configLike ? null : 0;
  const index = o.index !== undefined ? o.index : action === "squadron.create" || action === "buffer.close" ? null : INDEX;
  return {
    action,
    multisig: (o.multisig ?? MULTISIG).toBase58(),
    vaultIndex,
    transactionIndex: index === null ? null : index.toString(),
    payloadHash: sha(payload),
  };
}

/** A VaultTransaction account holding `compact`, serialized by the SDK. */
export function vaultTxAccount(
  o: { compact?: Uint8Array; index?: bigint; vaultIndex?: number; multisig?: PublicKey; ephemeralSigners?: number } = {},
): Uint8Array {
  const [d] = multisig.types.transactionMessageBeet.deserialize(Buffer.from(o.compact ?? messageBytes()));
  const account = multisig.accounts.VaultTransaction.fromArgs({
    multisig: o.multisig ?? MULTISIG,
    creator: member,
    index: Number(o.index ?? INDEX), // the SDK's bignum; test indexes are small
    bump: 254,
    vaultIndex: o.vaultIndex ?? 0,
    vaultBump: 253,
    ephemeralSignerBumps: new Uint8Array(o.ephemeralSigners ?? 0).fill(252),
    message: {
      numSigners: d.numSigners,
      numWritableSigners: d.numWritableSigners,
      numWritableNonSigners: d.numWritableNonSigners,
      accountKeys: d.accountKeys,
      instructions: d.instructions.map((ix) => ({
        programIdIndex: ix.programIdIndex,
        accountIndexes: Uint8Array.from(ix.accountIndexes),
        data: Uint8Array.from(ix.data),
      })),
      addressTableLookups: d.addressTableLookups.map((l) => ({
        accountKey: l.accountKey,
        writableIndexes: Uint8Array.from(l.writableIndexes),
        readonlyIndexes: Uint8Array.from(l.readonlyIndexes),
      })),
    },
  });
  return Uint8Array.from(account.serialize()[0]);
}

export const ADD_OTHER: multisig.types.ConfigAction[] = [{ __kind: "AddMember", newMember: { key: other, permissions: multisig.types.Permissions.all() } }];

/** A ConfigTransaction account, serialized by the SDK. */
export function configTxAccount(actions: multisig.types.ConfigAction[] = ADD_OTHER, index: bigint = INDEX): Uint8Array {
  const account = multisig.accounts.ConfigTransaction.fromArgs({ multisig: MULTISIG, creator: member, index: Number(index), bump: 254, actions });
  return Uint8Array.from(account.serialize()[0]);
}

/** The Borsh `Vec<ConfigAction>` of `actions`, as `config_transaction_create` carries it. */
export function configPayload(actions: multisig.types.ConfigAction[] = ADD_OTHER): Uint8Array {
  return argsWithoutMemo(multisig.instructions.configTransactionCreate({ multisigPda: MULTISIG, transactionIndex: INDEX, creator: member, rentPayer: member, actions }));
}

/** A TransactionBuffer account, serialized by the SDK. */
export function bufferAccount(o: { creator?: PublicKey; bufferIndex?: number; vaultIndex?: number; full: Uint8Array; written?: Uint8Array; hash?: Uint8Array }): Uint8Array {
  const account = multisig.accounts.TransactionBuffer.fromArgs({
    multisig: MULTISIG,
    creator: o.creator ?? member,
    bufferIndex: o.bufferIndex ?? 0,
    vaultIndex: o.vaultIndex ?? 0,
    finalBufferHash: [...(o.hash ?? createHash("sha256").update(o.full).digest())],
    finalBufferSize: o.full.length,
    buffer: Buffer.from(o.written ?? o.full),
  });
  return Uint8Array.from(account.serialize()[0]);
}

/** A buffer PDA from the seeds in the Squads source, derived with web3.js. */
export function bufferPda(creator: PublicKey, index: number): PublicKey {
  const enc = new TextEncoder();
  return PublicKey.findProgramAddressSync(
    [enc.encode("multisig"), MULTISIG.toBytes(), enc.encode("transaction_buffer"), creator.toBytes(), Uint8Array.of(index)],
    multisig.PROGRAM_ID,
  )[0];
}

export function bufferCreate(creator: PublicKey, full: Uint8Array, chunk: Uint8Array, o: { bufferIndex?: number; vaultIndex?: number; hash?: number[] } = {}): TransactionInstruction {
  return multisig.generated.createTransactionBufferCreateInstruction(
    { multisig: MULTISIG, transactionBuffer: bufferPda(creator, o.bufferIndex ?? 0), creator, rentPayer: creator },
    {
      args: {
        bufferIndex: o.bufferIndex ?? 0,
        vaultIndex: o.vaultIndex ?? 0,
        finalBufferHash: o.hash ?? [...createHash("sha256").update(full).digest()],
        finalBufferSize: full.length,
        buffer: chunk,
      },
    },
  );
}

export function bufferExtend(creator: PublicKey, chunk: Uint8Array, bufferIndex = 0): TransactionInstruction {
  return multisig.generated.createTransactionBufferExtendInstruction(
    { multisig: MULTISIG, transactionBuffer: bufferPda(creator, bufferIndex), creator },
    { args: { buffer: chunk } },
  );
}

export function createFromBuffer(creator: PublicKey, o: { bufferIndex?: number; vaultIndex?: number; ephemeralSigners?: number; index?: bigint } = {}): TransactionInstruction {
  const [transaction] = multisig.getTransactionPda({ multisigPda: MULTISIG, index: o.index ?? INDEX });
  return multisig.generated.createVaultTransactionCreateFromBufferInstruction(
    {
      vaultTransactionCreateItemMultisig: MULTISIG,
      vaultTransactionCreateItemTransaction: transaction,
      vaultTransactionCreateItemCreator: creator,
      vaultTransactionCreateItemRentPayer: creator,
      vaultTransactionCreateItemSystemProgram: SystemProgram.programId,
      transactionBuffer: bufferPda(creator, o.bufferIndex ?? 0),
      creator,
    },
    { args: { vaultIndex: o.vaultIndex ?? 0, ephemeralSigners: o.ephemeralSigners ?? 0, transactionMessage: new Uint8Array(6), memo: null } },
  );
}

export const PERCOLATOR = new PublicKey("EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB");

/** A permissionless Percolator refresh, the one venue prelude in use. */
export function venuePrelude(accounts: PublicKey[] = [oracle]): TransactionInstruction {
  return new TransactionInstruction({
    programId: PERCOLATOR,
    keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    data: Buffer.from([10, 0]),
  });
}

export { multisig };
