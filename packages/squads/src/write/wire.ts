import {
  AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SYSVAR_CLOCK_PUBKEY,
  TransactionInstruction, TransactionMessage, VersionedTransaction,
} from '@solana/web3.js';
import type { MessageV0 } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { U64Schema } from '@opensquadron/contracts';
import type { AccountInfo, Address, Ix, PreparedTx, PreparedTxPurpose, Reading, ReadOptions, Rpc, U64 } from '@opensquadron/contracts';
import {
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  clampPriorityFee,
  normalizePriorityFeeOptions,
  signingLookupTable,
} from '@opensquadron/solana';
import type { ClockRead, PriorityFeeOptions } from '@opensquadron/solana';
import { DEFAULT_MAX_PRIORITY_FEE_LAMPORTS } from '@opensquadron/txcheck';
import { Buffer } from './bytes.ts';

export { DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS, DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS };
export type { PriorityFeeOptions };

/** Named priority-fee options applied across Squads write builders. */
export interface WriteBuilderOptions {
  /** Priority fee floor and ceiling in micro-lamports per CU. Defaults to 10,000 and 50,000. */
  priorityFee?: PriorityFeeOptions;
  /** Maximum total priority fee in lamports; must not exceed txcheck's DEFAULT_MAX_PRIORITY_FEE_LAMPORTS. */
  maxPriorityFeeLamports?: bigint;
}

export const PACKET_BYTES = 1232;
export const MAX_COMPUTE = 1_400_000;
export const HEAP_BYTES = 262_144;
/** Conservative offline policy floors, not claims of measured mainnet consumption. */
export const COMPUTE_FLOORS: Readonly<Record<PreparedTxPurpose, number>> = {
  'squadron.create': 200_000, 'proposal.create': 100_000, 'proposal.vote': 50_000,
  'proposal.execute': 300_000, 'buffer.step': 50_000, 'accounts.close': 50_000,
};

export class SigningReadError extends Error {}
const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';
export class SimulationFailure extends Error {}

export function instruction(ix: Ix): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, 'base64'),
    keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
  });
}

/** Measure before serializing: web3.js has a bounded serialization buffer. */
export function wireSize(message: MessageV0): number {
  const short = (n: number) => n < 128 ? 1 : n < 16384 ? 2 : 3;
  return short(message.header.numRequiredSignatures) + 64 * message.header.numRequiredSignatures
    + 1 + 3 + short(message.staticAccountKeys.length) + 32 * message.staticAccountKeys.length + 32
    + short(message.compiledInstructions.length)
    + message.compiledInstructions.reduce((sum, ix) => sum + 1 + short(ix.accountKeyIndexes.length)
      + ix.accountKeyIndexes.length + short(ix.data.length) + ix.data.length, 0)
    + short(message.addressTableLookups.length)
    + message.addressTableLookups.reduce((sum, t) => sum + 32 + short(t.writableIndexes.length)
      + t.writableIndexes.length + short(t.readonlyIndexes.length) + t.readonlyIndexes.length, 0);
}

export async function verified(rpc: Rpc, addresses: Address[]): Promise<(AccountInfo | null)[]> {
  const result = await rpc.readVerified(addresses);
  const { endpoints, match } = result.read;
  if (!match || endpoints.length !== 2 || !endpoints[0] || !endpoints[1] || endpoints[0] === endpoints[1]) {
    throw new SigningReadError('Signing read mismatch: two independent endpoints must agree');
  }
  if (result.accounts.length !== addresses.length || result.accounts.some((a, i) => a && a.address !== addresses[i])) {
    throw new SigningReadError('Signing read returned accounts out of order');
  }
  return result.accounts;
}

export function accountBytes(account: AccountInfo | null | undefined, owner = squads.PROGRAM_ID): globalThis.Buffer {
  if (!account || account.owner !== owner.toBase58() || account.executable) throw new Error('Missing account or incorrect owner');
  return Buffer.from(account.dataB64, 'base64');
}

export function squadsBytes(account: AccountInfo | null | undefined, discriminator: number[]): globalThis.Buffer {
  const bytes = accountBytes(account);
  if (!bytes.subarray(0, 8).equals(Buffer.from(discriminator))) throw new Error('Incorrect Squads account discriminator');
  return bytes;
}

/** No lookup tables means no read: a verified read of nothing proves nothing and `readVerified` refuses it. */
export async function lookupTables(rpc: Rpc, addresses: Address[]): Promise<AddressLookupTableAccount[]> {
  if (addresses.length === 0) return [];
  if (new Set(addresses).size !== addresses.length) throw new Error('Duplicate lookup table');
  const accounts = await verified(rpc, addresses);
  return accounts.map((account, i) => signingLookupTable(account, addresses[i]!));
}

type ClockReader = { readClock(o?: ReadOptions): Promise<ClockRead> };

/**
 * Chain time for a time-lock decision, from both signing endpoints. A client with `readClock` applies the
 * Clock rule of `@opensquadron/solana` (earlier of two clocks that agree within bounds); any other `Rpc` falls
 * back to the byte-for-byte verified read, which is stricter and never weaker.
 */
export async function chainTime(rpc: Rpc): Promise<bigint> {
  if ('readClock' in rpc && typeof (rpc as Rpc & ClockReader).readClock === 'function') {
    const { clock, read } = await (rpc as Rpc & ClockReader).readClock();
    const [first, second] = read.endpoints;
    if (!read.match || !clock || read.endpoints.length !== 2 || !first || !second || first === second) {
      throw new SigningReadError('Signing read mismatch: two independent endpoints must agree on the clock');
    }
    if (!Number.isSafeInteger(clock.unixTimestamp)) throw new SigningReadError('Invalid verified Clock sysvar');
    return BigInt(clock.unixTimestamp);
  }
  const [clock] = await verified(rpc, [SYSVAR_CLOCK_PUBKEY.toBase58()]);
  const clockBytes = accountBytes(clock, new PublicKey(SYSVAR_OWNER));
  if (clockBytes.length !== 40) throw new Error('Invalid verified Clock sysvar');
  return clockBytes.readBigInt64LE(32);
}

export function compile(payer: Address, blockhash: string, instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[], units = MAX_COMPUTE, heap = 0, price = 0n): MessageV0 {
  return new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
      ...(heap ? [ComputeBudgetProgram.requestHeapFrame({ bytes: heap })] : []), ...instructions],
  }).compileToV0Message(tables);
}

type Metadata = Pick<PreparedTx, 'purpose' | 'multisig' | 'transactionIndex' | 'feePayer' | 'squadsInstructions' | 'preludePrograms'>;

export async function prepare(rpc: Rpc, metadata: Metadata, instructions: TransactionInstruction[],
  tables: AddressLookupTableAccount[], options: { simulate?: boolean; heap?: number; minimumUnits?: number; deferredUnits?: number;
    priorityFeeMicroLamports?: string; priorityFee?: PriorityFeeOptions; maxPriorityFeeLamports?: bigint } = {}): Promise<PreparedTx> {
  const block = await rpc.getLatestBlockhash();
  const executes = metadata.squadsInstructions.some(name => name === 'vault_transaction_execute' || name === 'config_transaction_execute');
  const heap = options.heap ?? (executes ? HEAP_BYTES : 0);
  if (!Number.isInteger(heap) || (heap !== 0 && (heap < 32_768 || heap > HEAP_BYTES || heap % 1024 !== 0))) {
    throw new Error('Heap frame must be 32 to 256 KiB in 1024-byte increments');
  }
  const floor = Math.max(COMPUTE_FLOORS[metadata.purpose], executes ? COMPUTE_FLOORS['proposal.execute'] : 0, options.minimumUnits ?? 0);
  if (!Number.isSafeInteger(floor) || floor < 1 || floor > MAX_COMPUTE) throw new Error('Invalid minimum compute units');
  const cap = options.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS;
  if (typeof cap !== 'bigint' || cap < 0n || cap > DEFAULT_MAX_PRIORITY_FEE_LAMPORTS) throw new Error('Invalid priority fee cap');
  const feeBounds = normalizePriorityFeeOptions(options.priorityFee);
  let suggested = 0n;
  if (options.priorityFeeMicroLamports !== undefined) suggested = BigInt(U64Schema.parse(options.priorityFeeMicroLamports));
  else if ('getPriorityFee' in rpc) {
    if (typeof rpc.getPriorityFee !== 'function') throw new Error('Invalid priority fee helper');
    const writable = [...new Set([metadata.feePayer, ...instructions.flatMap(ix => ix.keys.filter(k => k.isWritable).map(k => k.pubkey.toBase58()))])];
    type PriorityFeeRpc = Rpc & { getPriorityFee(writableAccounts?: Address[], percentile?: number, o?: PriorityFeeOptions): Promise<Reading<U64>> };
    const reading = await (rpc as PriorityFeeRpc).getPriorityFee(writable.slice(0, 128), 75, feeBounds);
    suggested = clampPriorityFee(BigInt(U64Schema.parse(reading.value)), feeBounds);
  }
  const price = (units: number) => {
    const maximum = cap * 1_000_000n / BigInt(units);
    return suggested < maximum ? suggested : maximum;
  };
  let units = options.simulate === false ? (options.deferredUnits ?? MAX_COMPUTE) : MAX_COMPUTE;
  if (!Number.isSafeInteger(units) || units < floor || units > MAX_COMPUTE) throw new Error('Invalid deferred compute units');
  let message = compile(metadata.feePayer, block.blockhash, instructions, tables, units, heap, price(units));
  if (wireSize(message) > PACKET_BYTES) throw new Error('Transaction exceeds 1232-byte packet limit');
  if (options.simulate !== false) {
    const simulation = await rpc.simulate(Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
      { sigVerify: false, replaceRecentBlockhash: true });
    if (simulation.err !== null) throw new SimulationFailure(`Simulation failed: ${simulation.err}`);
    const used = simulation.unitsConsumed;
    if (used === undefined || !Number.isSafeInteger(used) || used < 1 || used > MAX_COMPUTE) {
      throw new Error('Simulation did not return a usable compute measurement');
    }
    units = Math.min(MAX_COMPUTE, Math.max(Math.ceil(used * 1.2), floor));
    message = compile(metadata.feePayer, block.blockhash, instructions, tables, units, heap, price(units));
  }
  const requiredSigners = message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map(k => k.toBase58());
  return { ...metadata, txB64: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'),
    requiredSigners, computeUnitLimit: units, ...(heap ? { heapBytes: heap } : {}), lastValidBlockHeight: block.lastValidBlockHeight };
}
