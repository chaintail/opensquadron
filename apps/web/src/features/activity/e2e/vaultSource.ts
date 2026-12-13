/** Offline SDK-compiled JSON history with deterministic 64-byte identifiers, never signed or sent. */
import { PublicKey, SystemProgram, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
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
export const token = (from: string, to: string, program = TOKEN_PROGRAM, decimals = 6, mint = MINT) =>
  record(createTransferCheckedInstruction(new PublicKey(from), new PublicKey(mint), new PublicKey(to), signer,
    18_446_744_073_709_551_615n, decimals, [], new PublicKey(program)), 2);

export function reference(row: RawRecord) {
  return {
    signature: row.transaction.signatures[0]!, slot: row.slot, blockTime: row.blockTime, err: row.meta.err,
    memo: null, confirmationStatus: "finalized",
  };
}
