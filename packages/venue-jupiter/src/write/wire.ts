import { PublicKey } from '@solana/web3.js';
import type { Ix } from '@opensquadron/contracts';
import { Buffer } from './bytes.ts';

// Addresses/layouts measured in the F-07 snapshot, Jupiter deploy slot 465131236.
export const PROGRAM = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
export const POOL = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_CUSTODY = 'G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa';
export const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const USDT_CUSTODY = '4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SYSTEM = '11111111111111111111111111111111';
export const CUSTODIES = {
  SOL: '7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC: '5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH: 'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
} as const;
/** Each market custody's token mint, read from the custody accounts of the F-07 snapshot. */
export const CUSTODY_MINTS: Readonly<Record<keyof typeof CUSTODIES, string>> = {
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
};
export const INCREASE = Buffer.from([184, 85, 199, 24, 105, 171, 156, 56]);
export const DECREASE = Buffer.from([74, 198, 195, 86, 193, 99, 1, 79]);
export const POSITION_DISC = Buffer.from([170, 188, 143, 228, 122, 64, 247, 208]);
export const REQUEST_DISC = Buffer.from([12, 38, 250, 199, 46, 154, 32, 216]);
export const CUSTODY_DISC = Buffer.from([1, 184, 48, 81, 93, 131, 63, 145]);

export const key = (address: string): Buffer => new PublicKey(address).toBuffer();
export const addressAt = (b: Buffer, offset: number): string => new PublicKey(b.subarray(offset, offset + 32)).toBase58();
export function pda(seeds: Buffer[], program = PROGRAM): string {
  return PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
}
export function u64(value: bigint): Buffer {
  if (value < 0n || value > 18446744073709551615n) throw new RangeError('Value outside u64');
  const b = Buffer.alloc(8); b.writeBigUInt64LE(value); return b;
}
export function counter(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('Invalid transaction index');
  const v = BigInt(value); u64(v); return v;
}
/** Exact adapter conversion; reject precision loss rather than silently rounding. */
export function atoms(value: string, decimals = 6): bigint {
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) throw new Error('Expected a nonnegative exact decimal');
  const [whole = '', fraction = ''] = value.split('.');
  if (/[^0]/.test(fraction.slice(decimals))) throw new Error('Amount exceeds token precision');
  const result = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.slice(0, decimals).padEnd(decimals, '0') || '0');
  u64(result); return result;
}
export function decimal(value: bigint, decimals = 6): string {
  const scale = 10n ** BigInt(decimals);
  const fraction = (value % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${value / scale}${fraction ? `.${fraction}` : ''}`;
}
export function bps(value: number): bigint {
  if (!Number.isInteger(value) || value < 0 || value > 10000) throw new Error('Invalid slippage basis points');
  return BigInt(value);
}
export function positionAddress(owner: string, custody: string, collateral: string, side: 'long' | 'short'): string {
  return pda([Buffer.from('position'), key(owner), key(POOL), key(custody), key(collateral), Buffer.from([side === 'long' ? 1 : 2])]);
}
export function requestAddress(position: string, index: bigint, increase: boolean): string {
  return pda([Buffer.from('position_request'), key(position), u64(index), Buffer.from([increase ? 1 : 2])]);
}
export function tokenAddress(owner: string, mint: string): string {
  return pda([key(owner), key(TOKEN), key(mint)], ATA);
}
export function requestIx(owner: string, position: string, custody: string, collateral: string, mint: string, index: bigint, increase: boolean, data: Buffer): Ix {
  const request = requestAddress(position, index, increase);
  const addresses = [owner, tokenAddress(owner, mint), pda([Buffer.from('perpetuals')]), POOL, position,
    request, tokenAddress(request, mint), custody, collateral, mint, PROGRAM, TOKEN, ATA, SYSTEM,
    pda([Buffer.from('__event_authority')]), PROGRAM];
  return { programId: PROGRAM, dataB64: data.toString('base64'), keys: addresses.map((pubkey, i) => ({
    pubkey, isSigner: i === 0, isWritable: [0, 1, 5, 6].includes(i) || (increase && i === 4),
  })) };
}

/** Strict Borsh cursor: every option tag, bool and bound is checked. */
export class Cursor {
  offset: number;
  readonly bytes: Buffer;
  constructor(bytes: Buffer, offset = 0) { this.bytes = bytes; this.offset = offset; }
  take(length: number): Buffer {
    if (this.offset + length > this.bytes.length) throw new Error('Truncated Borsh data');
    const b = this.bytes.subarray(this.offset, this.offset + length); this.offset += length; return b;
  }
  byte(): number { return this.take(1)[0]!; }
  bool(): boolean { const v = this.byte(); if (v > 1) throw new Error('Invalid bool'); return v === 1; }
  uint(): bigint { return this.take(8).readBigUInt64LE(); }
  option<T>(read: () => T): T | null {
    const tag = this.byte(); if (tag > 1) throw new Error('Invalid option'); return tag === 1 ? read() : null;
  }
}
