/** Adapted from Squads public-v4-client @ 02bbd7d4, MIT. See ../LICENSE.public-v4-client. */
import type { PublicKey } from '@solana/web3.js';
import type { Ix } from "@opensquadron/contracts";
import type { AccountRole, DescribedField } from './types.ts';

export const address = (label: string, key: PublicKey | string): DescribedField => ({
  label,
  value: { kind: 'address', value: typeof key === 'string' ? key : key.toBase58() },
});

export const lamports = (label: string, value: bigint): DescribedField => ({
  label,
  value: { kind: 'lamports', value },
});

export const text = (label: string, value: string): DescribedField => ({
  label,
  value: { kind: 'text', value },
});

/** Pairs the instruction's accounts with role names. Extra accounts get a generic name. */
export function nameAccounts(ix: Ix, roles: readonly string[]): AccountRole[] {
  return ix.keys.map((account, i) => ({
    role: roles[i] ?? `Extra account ${i + 1}`,
    address: account.pubkey,
    isSigner: account.isSigner,
    isWritable: account.isWritable,
  }));
}

export const accountAt = (ix: Ix, index: number): string | null =>
  ix.keys[index]?.pubkey ?? null;

const LAMPORTS_PER_SOL = BigInt(1_000_000_000);
const ZERO = BigInt(0);

function splitSol(value: bigint) {
  const abs = value < ZERO ? -value : value;
  return {
    sign: value < ZERO ? '-' : '',
    whole: abs / LAMPORTS_PER_SOL,
    fraction: (abs % LAMPORTS_PER_SOL).toString().padStart(9, '0').replace(/0+$/, ''),
  };
}

export function formatSol(value: bigint): string {
  const { sign, whole, fraction } = splitSol(value);
  return `${sign}${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''} SOL`;
}

/** Plain decimal SOL for an input field, the inverse of `parseSol`. */
export function toSolString(value: bigint): string {
  const { sign, whole, fraction } = splitSol(value);
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Parses a decimal SOL amount without floating point. Returns null for invalid input. */
export function parseSol(input: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{0,9}))?$/.exec(input.trim());
  if (!match) return null;
  const [, whole, fraction = ''] = match;
  return BigInt(whole!) * LAMPORTS_PER_SOL + BigInt(fraction.padEnd(9, '0'));
}

export const formatBps = (bps: number): string => `${(bps / 100).toFixed(2)}% (${bps} bps)`;
