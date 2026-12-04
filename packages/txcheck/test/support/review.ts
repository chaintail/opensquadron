/**
 * Helpers of the independent txcheck review (Gemini, review-txcheck-gemini.md), ported from
 * /tmp/claude-1000/opensquadron-review-txcheck-gemini/helpers.ts with package imports.
 */
import { createHash } from "node:crypto";
import * as web3 from "@solana/web3.js";
import type * as Web3Types from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { PreparedTx, PreparedTxPurpose } from "@opensquadron/contracts";
import * as testkit from "@opensquadron/testkit";
import * as txcheck from "../../src/index.ts";
import * as wire from "../../src/wire.ts";

export { web3, squads, txcheck, wire, testkit };

export const {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} = web3;

export const BLOCKHASH = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA";

export function keypair(seed: number): Web3Types.Keypair {
  return Keypair.fromSeed(new Uint8Array(32).fill(seed));
}

export const memberKp = keypair(11);
export const agentKp = keypair(12);
export const attackerKp = keypair(13);
export const createKp = keypair(14);
export const preludeProgram = keypair(15).publicKey;
export const oracle = keypair(16).publicKey;

export const member = memberKp.publicKey;
export const agent = agentKp.publicKey;
export const attacker = attackerKp.publicKey;
export const createKey = createKp.publicKey;

export const MULTISIG = squads.getMultisigPda({ createKey })[0];
export const INDEX = 7n;
export const VAULT0 = squads.getVaultPda({ multisigPda: MULTISIG, index: 0 })[0];
export const VAULT1 = squads.getVaultPda({ multisigPda: MULTISIG, index: 1 })[0];

export function sha256(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(bytes).digest());
}

export function bufferPda(multisigPda: Web3Types.PublicKey, creator: Web3Types.PublicKey, bufferIndex: number): Web3Types.PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("multisig"), multisigPda.toBuffer(), Buffer.from("transaction_buffer"), creator.toBuffer(), Buffer.from([bufferIndex])],
    squads.PROGRAM_ID,
  )[0];
}

export function buildPrepared(opts: {
  purpose: PreparedTxPurpose;
  instructions: Web3Types.TransactionInstruction[];
  payer: Web3Types.PublicKey;
  multisig?: Web3Types.PublicKey;
  transactionIndex?: bigint | null;
  blockhash?: string;
  legacy?: boolean;
  lookups?: Web3Types.AddressLookupTableAccount[];
  computeUnitLimit?: number;
  heapBytes?: number;
  preludePrograms?: Web3Types.PublicKey[];
  partialSigners?: Web3Types.Keypair[];
}): PreparedTx {
  const msg = new TransactionMessage({
    payerKey: opts.payer,
    recentBlockhash: opts.blockhash ?? BLOCKHASH,
    instructions: opts.instructions,
  });
  const compiled = opts.legacy ? msg.compileToLegacyMessage() : msg.compileToV0Message(opts.lookups ?? []);
  const tx = new VersionedTransaction(compiled);
  if (opts.partialSigners?.length) tx.sign(opts.partialSigners);
  const squadsInstructions: string[] = [];
  for (const ix of opts.instructions) {
    if (ix.programId.toBase58() === txcheck.SQUADS_PROGRAM_ID) {
      squadsInstructions.push(txcheck.squadsInstructionName(ix.data) ?? "unknown");
    }
  }
  const prepared: PreparedTx = {
    txB64: Buffer.from(tx.serialize()).toString("base64"),
    purpose: opts.purpose,
    multisig: (opts.multisig ?? MULTISIG).toBase58(),
    feePayer: opts.payer.toBase58(),
    requiredSigners: compiled.staticAccountKeys.slice(0, compiled.header.numRequiredSignatures).map((k) => k.toBase58()),
    squadsInstructions,
    preludePrograms: (opts.preludePrograms ?? []).map((k) => k.toBase58()),
    computeUnitLimit: opts.computeUnitLimit ?? 0,
    lastValidBlockHeight: 1000,
  };
  if (opts.heapBytes !== undefined) prepared.heapBytes = opts.heapBytes;
  const idx = opts.transactionIndex === undefined ? INDEX : opts.transactionIndex;
  if (idx !== null) prepared.transactionIndex = idx.toString();
  return prepared;
}

export function fromWire(prepared: PreparedTx, bytes: Uint8Array): PreparedTx {
  return { ...prepared, txB64: Buffer.from(bytes).toString("base64") };
}

export function wireBytes(prepared: PreparedTx): Uint8Array {
  return Uint8Array.from(Buffer.from(prepared.txB64, "base64"));
}

export function signAndSend(svm: testkit.Svm, prepared: PreparedTx, signers: Web3Types.Keypair[]) {
  const tx = VersionedTransaction.deserialize(wireBytes(prepared));
  tx.sign(signers);
  const res = svm.sendTransaction(tx);
  const err = "err" in res && typeof res.err === "function" ? res.err().toString() : null;
  testkit.advance(svm);
  return { ok: err === null, err, raw: res };
}

export function setLoadedAccountsDataSizeLimit(bytes: number): Web3Types.TransactionInstruction {
  const data = Buffer.alloc(5);
  data[0] = 4;
  data.writeUInt32LE(bytes, 1);
  return new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data });
}

export function createOnChainAlt(
  svm: testkit.Svm,
  _authority: Web3Types.Keypair,
  addresses: Web3Types.PublicKey[],
): Web3Types.AddressLookupTableAccount {
  const key = Keypair.generate().publicKey;
  const data = Buffer.alloc(56 + addresses.length * 32);
  data.writeUInt32LE(1, 0); // LookupTable account type
  data.writeBigUInt64LE((1n << 64n) - 1n, 4); // deactivation_slot = u64::MAX (active)
  data.writeBigUInt64LE(0n, 12); // last_extended_slot
  data[20] = 0; // last_extended_slot_start_index
  data[21] = 0; // authority: None (frozen)
  addresses.forEach((a, i) => a.toBuffer().copy(data, 56 + i * 32));
  svm.setAccount(key, {
    lamports: svm.minimumBalanceForRentExemption(data.length),
    data,
    owner: AddressLookupTableProgram.programId,
    executable: false,
  });
  return new AddressLookupTableAccount({
    key,
    state: AddressLookupTableAccount.deserialize(data),
  });
}

// ---- intents and evidence for the new API (FIX-TXCHECK); built with node:crypto and the SDK only ----

export function shaHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The compact message of `message` with `tables`, encoded by the SDK: what a vault intent hashes. */
export function compact(message: Web3Types.TransactionMessage, vault: Web3Types.PublicKey, tables: Web3Types.AddressLookupTableAccount[] = []): Uint8Array {
  return Uint8Array.from(squads.utils.transactionMessageToMultisigTransactionMessageBytes({ message, addressLookupTableAccounts: tables, vaultPda: vault }));
}

/** The message a VaultTransaction account stores, re-encoded compactly by the SDK: what a vote on it binds. */
export function storedPayload(data: Uint8Array): Uint8Array {
  const [vt] = squads.accounts.VaultTransaction.deserialize(Buffer.from(data));
  const m = vt.message;
  const [out] = squads.types.transactionMessageBeet.serialize({
    numSigners: m.numSigners,
    numWritableSigners: m.numWritableSigners,
    numWritableNonSigners: m.numWritableNonSigners,
    accountKeys: m.accountKeys,
    instructions: m.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accountIndexes: [...ix.accountIndexes], data: [...ix.data] })),
    addressTableLookups: m.addressTableLookups.map((l) => ({ accountKey: l.accountKey, writableIndexes: [...l.writableIndexes], readonlyIndexes: [...l.readonlyIndexes] })),
  });
  return Uint8Array.from(out);
}

/** Account data as the device reads it. */
export function accountData(svm: testkit.Svm, address: Web3Types.PublicKey): Uint8Array {
  const a = svm.getAccount(address);
  if (!a) throw new Error(`no account at ${address.toBase58()}`);
  return Uint8Array.from(a.data);
}

/** What the person was shown. */
export function shown(
  action: txcheck.SignAction,
  payload: Uint8Array,
  o: { multisig?: Web3Types.PublicKey; index?: bigint | null; vaultIndex?: number | null } = {},
): txcheck.SignIntent {
  const configLike = action === "squadron.create" || action.startsWith("config.");
  return {
    action,
    multisig: (o.multisig ?? MULTISIG).toBase58(),
    vaultIndex: o.vaultIndex !== undefined ? o.vaultIndex : configLike ? null : 0,
    transactionIndex: o.index === null ? null : (o.index ?? INDEX).toString(),
    payloadHash: shaHex(payload),
  };
}

export function code(r: { ok: true } | { ok: false; refusal: { code: string } }): string {
  return r.ok ? "accepted" : r.refusal.code;
}
