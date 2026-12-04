import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { HexSchema, InnerPlanSchema } from '@opensquadron/contracts';
import type { AccountInfo, InnerPlan, VoteArgs } from '@opensquadron/contracts';
import { Buffer } from './bytes.ts';

/** Snapshot before the first await; the frozen VoteArgs schema drops this field. */
export function reviewedTransactionHash(input: VoteArgs): string | undefined {
  const hash = 'expectedTransactionHash' in input && input.expectedTransactionHash !== undefined
    ? HexSchema.parse(input.expectedTransactionHash) : undefined;
  if (hash !== undefined && hash.length !== 64) throw new Error('Expected transaction hash must be SHA-256');
  return hash;
}

export async function assertTransactionHash(account: AccountInfo, expectedHash?: string): Promise<void> {
  if (expectedHash === undefined) return;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(Buffer.from(account.dataB64, 'base64'))));
  if (Buffer.from(digest).toString('hex') !== expectedHash) throw new Error('Reviewed transaction hash mismatch');
}

export class PlanChanged extends Error {
  readonly plan: InnerPlan;
  readonly transactionIndex: string;
  constructor(plan: InnerPlan, transactionIndex: string) {
    super('Rebuilt plan changed: review the new plan before creating or approving it');
    this.name = 'PlanChanged'; this.plan = plan; this.transactionIndex = transactionIndex;
  }
}

export class TimeLockNotReleased extends Error {
  /** Unix seconds, exact, from the verified Approved timestamp plus time lock. */
  readonly releaseTime: string;
  constructor(releaseTime: bigint) {
    super(`Time lock not released until Unix second ${releaseTime}`);
    this.name = 'TimeLockNotReleased'; this.releaseTime = releaseTime.toString();
  }
}

/** Compare with the reviewed plan, allowing only transaction-derived addresses to move. */
export function planAtIndex(plan: InnerPlan, multisigPda: PublicKey, oldIndex: bigint, newIndex: bigint): InnerPlan {
  const [oldTx] = squads.getTransactionPda({ multisigPda, index: oldIndex });
  const [newTx] = squads.getTransactionPda({ multisigPda, index: newIndex });
  // The vault is independent of the transaction index and must remain unchanged.
  const replacements = new Map([[oldTx.toBase58(), newTx.toBase58()]]);
  for (let i = 0; i < plan.ephemeralSigners; i++) {
    replacements.set(squads.getEphemeralSignerPda({ transactionPda: oldTx, ephemeralSignerIndex: i })[0].toBase58(),
      squads.getEphemeralSignerPda({ transactionPda: newTx, ephemeralSignerIndex: i })[0].toBase58());
  }
  const bytePairs = [...replacements].map(([from, to]) => [new PublicKey(from).toBuffer(), new PublicKey(to).toBuffer()] as const);
  const rebind = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) return value.map(item => rebind(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rebind(v, k)]));
    if (typeof value !== 'string') return value;
    if (key !== 'dataB64') return replacements.get(value) ?? value;
    const source = Buffer.from(value, 'base64');
    const result = Buffer.from(source);
    // Compare every replacement against the original bytes; never chain substitutions.
    for (let offset = 0; offset + 32 <= source.length; offset++) {
      const pair = bytePairs.find(([from]) => source.subarray(offset, offset + 32).equals(from));
      if (pair) { result.set(pair[1], offset); offset += 31; }
    }
    return result.toString('base64');
  };
  return InnerPlanSchema.parse(rebind(plan));
}

export function requireInnerSigners(plan: InnerPlan, vault: PublicKey, transaction: PublicKey): void {
  const allowed = new Set([vault.toBase58(), ...Array.from({ length: plan.ephemeralSigners }, (_, ephemeralSignerIndex) =>
    squads.getEphemeralSignerPda({ transactionPda: transaction, ephemeralSignerIndex })[0].toBase58())]);
  for (const ix of plan.instructions) for (const key of ix.keys) {
    if (key.isSigner && !allowed.has(key.pubkey)) throw new Error(`Inner signer ${key.pubkey} is not the vault or this transaction's ephemeral signer`);
  }
}
