/** Offline SDK-compiled JSON history with deterministic 64-byte identifiers, never signed or sent. */
import { AddressLookupTableAccount, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { createTransferCheckedInstruction } from "@solana/spl-token";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { defaultSettings } from "../../../app/settings.ts";

export const settings = {
  ...defaultSettings({ serverUrl: "" }),
  rpcPrimary: "https://history-one.test/rpc?token=never-show",
  rpcSecondary: "https://history-two.test/rpc?token=hidden",
};
export const signer = new PublicKey(Uint8Array.from([88, ...Array(31).fill(102)]));
export const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed)).toBase58();
export const MINT = key(4);
export const TOKEN = key(5);
export const OTHER = key(6);
const blockhash = key(8);

function compile(instruction: TransactionInstruction) {
  return new TransactionMessage({ payerKey: signer, recentBlockhash: blockhash, instructions: [instruction] }).compileToLegacyMessage();
}
export function signature(seed: number) {
  return compile(new TransactionInstruction({ keys: [], programId: SystemProgram.programId, data: Buffer.alloc(64, seed) }))
    .instructions[0]!.data;
}

export function record(ix: TransactionInstruction, seed = 1) {
  const msg = compile(ix);
  return {
    version: "legacy" as string | number, slot: 20_000 - seed, blockTime: 1_796_385_300 - seed,
    meta: {
      err: null as unknown, fee: 5000, innerInstructions: [] as unknown[],
      loadedAddresses: { writable: [] as string[], readonly: [] as string[] },
    },
    transaction: {
      signatures: [signature(seed)],
      message: {
        header: msg.header, recentBlockhash: msg.recentBlockhash,
        accountKeys: msg.accountKeys.map(key => key.toBase58()), instructions: msg.instructions,
      },
    },
  };
}
export type RawRecord = ReturnType<typeof record>;
export const sol = (address: string, seed = 1, lamports = 9_007_199_254_740_993n) =>
  record(SystemProgram.transfer({ fromPubkey: signer, toPubkey: new PublicKey(address), lamports }), seed);
export const token = (from: string, to: string, program = TOKEN_PROGRAM, decimals = 6, mint = MINT, amount = 18_446_744_073_709_551_615n) =>
  record(createTransferCheckedInstruction(new PublicKey(from), new PublicKey(mint), new PublicKey(to), signer,
    amount, decimals, [], new PublicKey(program)), 2);

export function reference(row: RawRecord) {
  return {
    signature: row.transaction.signatures[0]!, slot: row.slot, blockTime: row.blockTime, err: row.meta.err,
    memo: null, confirmationStatus: "finalized",
  };
}
/** Keep bare lamport integers exact across the fixture's JSON boundary. */
export function rpcJson(value: unknown) {
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? "__integer:" + v : v)
    .replace(/"__integer:(-?\d+)"/g, "$1");
}

export function solChange(recipient: string, before: bigint, gain: bigint, seed = 1) {
  const row = sol(recipient, seed, gain);
  return { ...row, meta: {
    ...row.meta,
    preBalances: [gain + 10_000n, before, 1n],
    postBalances: [5_000n, before + gain, 1n],
  } };
}

export function tokenRow(accountIndex: number, owner: string, amount: bigint, programId = TOKEN_PROGRAM) {
  return {
    accountIndex, programId, owner, mint: MINT,
    uiTokenAmount: { amount: String(amount), decimals: 6, uiAmount: null, uiAmountString: "ignored" },
  };
}

export function tokenChange(owner: string, before: bigint, credited: bigint, program = TOKEN_PROGRAM) {
  const row = token(OTHER, TOKEN, program, 6, MINT, 1_000_001n);
  const index = row.transaction.message.accountKeys.indexOf(TOKEN);
  return { ...row, meta: {
    ...row.meta,
    preTokenBalances: [tokenRow(index, owner, before, program)],
    postTokenBalances: [tokenRow(index, owner, before + credited, program)],
  } };
}

/** A v0 message with two inner actions, a checked transfer and a separate SOL payment.
 * The outer program and identifiers are synthetic. No claim about who sent a payment.
 */
export function innerToken(owner: string) {
  const payment = createTransferCheckedInstruction(new PublicKey(OTHER), new PublicKey(MINT), new PublicKey(TOKEN), signer, 1_000_001n, 6);
  const separate = SystemProgram.transfer({ fromPubkey: signer, toPubkey: new PublicKey(key(12)), lamports: 100n });
  const inner = [payment, separate];
  const outer = new TransactionInstruction({
    programId: new PublicKey(key(14)), data: Buffer.from([10, 20]),
    keys: inner.flatMap(ix => [...ix.keys, { pubkey: ix.programId, isSigner: false, isWritable: false }]),
  });
  const table = new AddressLookupTableAccount({
    key: new PublicKey(key(15)),
    state: {
      deactivationSlot: 18_446_744_073_709_551_615n, lastExtendedSlot: 3, lastExtendedSlotStartIndex: 0,
      addresses: [MINT, OTHER, TOKEN].map(k => new PublicKey(k)),
    },
  });
  const message = new TransactionMessage({ instructions: [outer], payerKey: signer, recentBlockhash: blockhash }).compileToV0Message([table]);
  const loaded = message.resolveAddressTableLookups([table]);
  const all = [...message.staticAccountKeys, ...loaded.writable, ...loaded.readonly].map(k => k.toBase58());
  const selected = all.indexOf(TOKEN);
  const raw = 9_007_199_254_740_993n;
  const row = record(outer, 3);
  const ix = message.compiledInstructions[0]!;
  return {
    ...row, version: 0,
    transaction: {
      signatures: row.transaction.signatures,
      message: {
        header: message.header, recentBlockhash: blockhash, accountKeys: message.staticAccountKeys.map(k => k.toBase58()),
        addressTableLookups: message.addressTableLookups.map(t => ({ ...t, accountKey: t.accountKey.toBase58() })),
        instructions: [{ programIdIndex: ix.programIdIndex, accounts: ix.accountKeyIndexes, data: row.transaction.message.instructions[0]!.data }],
      },
    },
    meta: {
      ...row.meta,
      loadedAddresses: { writable: loaded.writable.map(k => k.toBase58()), readonly: loaded.readonly.map(k => k.toBase58()) },
      innerInstructions: [{ index: 0, instructions: inner.map(call => ({
        programIdIndex: all.indexOf(call.programId.toBase58()),
        accounts: call.keys.map(k => all.indexOf(k.pubkey.toBase58())), data: compile(call).instructions[0]!.data,
      })) }],
      preTokenBalances: [tokenRow(all.indexOf(OTHER), signer.toBase58(), 1_000_001n), tokenRow(selected, owner, raw)],
      postTokenBalances: [tokenRow(selected, owner, raw + 1_000_001n), tokenRow(all.indexOf(OTHER), signer.toBase58(), 0n)],
    },
  };
}
