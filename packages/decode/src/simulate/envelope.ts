import { Buffer } from './bytes.ts';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import type { Address, Ix, OuterPrelude } from '@opensquadron/contracts';
import { decompileStoredMessage } from '../core/message.ts';
import { decodeBase64, encodeBase64 } from '../core/bytes.ts';

export function instruction(ix: Ix): TransactionInstruction {
  return new TransactionInstruction({ programId: new PublicKey(ix.programId),
    keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })), data: Buffer.from(decodeBase64(ix.dataB64)) });
}

/** Simulation-only unsigned bytes. Stored message and tables must come from the caller's verified reads. */
export function buildSimulationEnvelope(input: {
  vault: Address;
  /** A funded account other than the vault keeps transaction fees out of vault balance comparisons. */
  feePayer: Address;
  message: Parameters<typeof decompileStoredMessage>[0];
  encoding?: 'borsh' | 'compact';
  lookupTables?: readonly AddressLookupTableAccount[];
  prelude?: OuterPrelude;
  blockhash: string;
}): string {
  if (input.vault === input.feePayer) throw new Error('Simulation fee payer must differ from vault');
  const inner = decompileStoredMessage(input.message, input);
  if (!inner.length) throw new Error('Empty vault message');
  const units = input.prelude?.computeUnitLimit ?? 400_000;
  if (!Number.isInteger(units) || units < 1 || units > 1_400_000) throw new Error('Invalid compute unit limit');
  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units })];
  if (input.prelude?.heapBytes !== undefined) {
    const bytes = input.prelude.heapBytes;
    if (!Number.isInteger(bytes) || bytes < 32768 || bytes > 262144 || bytes % 1024 !== 0) throw new Error('Invalid heap frame');
    budget.push(ComputeBudgetProgram.requestHeapFrame({ bytes }));
  }
  const tables = input.lookupTables ?? [];
  for (const address of input.prelude?.lookupTables ?? []) {
    if (!tables.some(t => t.key.toBase58() === address)) throw new Error(`Missing prelude lookup table ${address}`);
  }
  // Recompile decompiled instructions. web3.js keeps every invoked program in static keys,
  // even when Squads stored that program in a lookup table. Fresh venue prelude runs first.
  const message = new TransactionMessage({ payerKey: new PublicKey(input.feePayer), recentBlockhash: input.blockhash,
    instructions: [...budget, ...(input.prelude?.instructions ?? []).map(instruction), ...inner.map(instruction)] }).compileToV0Message([...tables]);
  if (!message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).some(k => k.toBase58() === input.vault)) {
    throw new Error('Vault must be a signer of the inner message');
  }
  const bytes = new VersionedTransaction(message).serialize();
  if (bytes.length > 1232) throw new Error('Simulation envelope exceeds packet limit');
  return encodeBase64(bytes);
}
