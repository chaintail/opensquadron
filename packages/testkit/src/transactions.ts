// Adapted from perps-sim/src/harness.mjs; ISC notice in ../NOTICE.
import { TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { AddressLookupTableAccount, Keypair, TransactionInstruction } from '@solana/web3.js';
import type { Svm } from './svm.ts';

export const PACKET = 1232;
export interface Invocation {
  program: string;
  depth: number;
  maxDepth: number;
  parent: string | null;
  root: string;
  ok: boolean | null;
}
export interface TransactionResult {
  label: string;
  ok: boolean;
  error: string | null;
  size: number;
  unitsConsumed: bigint;
  logs: string[];
  calls: Invocation[];
  maxDepth: number;
}

/** Invocation depth is measured from the runtime log, never inferred from instruction names. */
export function parseLogs(logs: readonly string[]): { calls: Invocation[]; maxDepth: number } {
  const stack: Invocation[] = [];
  const calls: Invocation[] = [];
  let maxDepth = 0;
  for (const line of logs) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      const program = invoke[1]!;
      const depth = Number(invoke[2]);
      const call: Invocation = { program, depth, maxDepth: depth, parent: stack.at(-1)?.program ?? null, root: stack[0]?.program ?? program, ok: null };
      for (const ancestor of stack) ancestor.maxDepth = Math.max(ancestor.maxDepth, depth);
      maxDepth = Math.max(maxDepth, depth);
      calls.push(call);
      stack.push(call);
    } else if (/^Program \w+ (success|failed: .*)$/.test(line)) {
      const call = stack.pop();
      if (call) call.ok = line.endsWith(' success');
    }
  }
  return { calls, maxDepth };
}

export function sendV0(
  svm: Svm, payer: Keypair, signers: readonly Keypair[], instructions: readonly TransactionInstruction[],
  label = 'local transaction', lookupTables: AddressLookupTableAccount[] = [],
): TransactionResult {
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: svm.latestBlockhash(), instructions: [...instructions] }).compileToV0Message(lookupTables);
  // VersionedTransaction serialization has a bounded buffer; measure before serializing oversized messages.
  const shortLength = (n: number): number => n < 128 ? 1 : n < 16384 ? 2 : 3;
  const size = shortLength(message.header.numRequiredSignatures) + 64 * message.header.numRequiredSignatures
    + 1 + 3 + shortLength(message.staticAccountKeys.length) + 32 * message.staticAccountKeys.length + 32
    + shortLength(message.compiledInstructions.length)
    + message.compiledInstructions.reduce((sum, ix) => sum + 1 + shortLength(ix.accountKeyIndexes.length) + ix.accountKeyIndexes.length + shortLength(ix.data.length) + ix.data.length, 0)
    + shortLength(message.addressTableLookups.length)
    + message.addressTableLookups.reduce((sum, table) => sum + 32 + shortLength(table.writableIndexes.length) + table.writableIndexes.length + shortLength(table.readonlyIndexes.length) + table.readonlyIndexes.length, 0);
  if (size > PACKET) return { label, ok: false, error: `Transaction too large: ${size} > ${PACKET} bytes`, size, unitsConsumed: 0n, logs: [], calls: [], maxDepth: 0 };
  const transaction = new VersionedTransaction(message);
  transaction.sign([...signers]);
  const result = svm.sendTransaction(transaction);
  const failed = 'err' in result;
  const metadata = failed ? result.meta() : result;
  const logs = metadata.logs();
  return { label, ok: !failed, error: failed ? result.toString() : null, size, unitsConsumed: metadata.computeUnitsConsumed(), logs, ...parseLogs(logs) };
}

export function requireSuccess(result: TransactionResult): TransactionResult {
  if (!result.ok) {
    const firstError = result.logs.findIndex(line => /failed|Error|error/.test(line));
    const context = firstError < 0 ? [] : result.logs.slice(Math.max(0, firstError - 3), firstError + 4);
    throw new Error(`${result.label}: ${result.error}\n${context.join('\n')}`);
  }
  return result;
}

/** A system transfer encoded with u64 lamports, keeping balances exact even above 2^53. */
export function systemTransferData(lamports: bigint): Buffer {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(lamports, 4);
  return data;
}
