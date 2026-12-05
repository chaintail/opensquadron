import { PublicKey } from '@solana/web3.js';
import type { DecodedAction, Ix, PerpsVenue } from '@opensquadron/contracts';
import { addressAt, AMM_CTX, ASSET, CORE, DEX, DEX_VAULT, LP, MATCHER, SYSTEM, TOKEN, USDC, decimal, symbolFor, tokenAccount } from './wire.ts';

export interface PercolatorRefresh {
  mode: 'refresh' | 'forceHaircut' | 'probeBankrupt';
  market: string;
  account: string;
  owner?: string;
}

const unknown = (i: Ix): DecodedAction => ({ kind: 'unknown', programId: i.programId, accounts: i.keys, dataHex: Buffer.from(i.dataB64, 'base64').toString('hex') });

function hasPrivileges(keys: Ix['keys'], n: number, requireSigner: boolean, requireWritable: boolean, address?: string): boolean {
  const k = keys[n];
  return !!k && (!requireSigner || k.isSigner) && (!requireWritable || k.isWritable) && (!address || k.pubkey === address);
}

function isFixedAccount(keys: Ix['keys'], n: number, writable: boolean, address?: string): boolean {
  const k = keys[n];
  return !!k && !k.isSigner && k.isWritable === writable && (!address || k.pubkey === address);
}

function orientBilateral(keys: Ix['keys'], counterparty?: string): { side: 'long' | 'short'; account: string } | null {
  const longPortfolio = keys[2]?.pubkey, longOwner = keys[3];
  const shortPortfolio = keys[4]?.pubkey, shortOwner = keys[5];
  if (!longPortfolio || !longOwner || !shortPortfolio || !shortOwner) return null;
  if (longPortfolio === shortPortfolio || longOwner.pubkey === shortOwner.pubkey) return null;
  if (counterparty !== undefined) {
    if (longPortfolio === counterparty) return { side: 'short', account: shortPortfolio };
    if (shortPortfolio === counterparty) return { side: 'long', account: longPortfolio };
    return null;
  }
  const longW = longOwner.isWritable, shortW = shortOwner.isWritable;
  const longPda = !PublicKey.isOnCurve(new PublicKey(longOwner.pubkey).toBytes());
  const shortPda = !PublicKey.isOnCurve(new PublicKey(shortOwner.pubkey).toBytes());
  const byWritable: 'long' | 'short' | null = longW !== shortW ? (longW ? 'long' : 'short') : null;
  const byPda: 'long' | 'short' | null = longPda !== shortPda ? (longPda ? 'long' : 'short') : null;
  if (byWritable && byPda && byWritable !== byPda) return null;
  const side = byWritable ?? byPda;
  if (!side) return null;
  return { side, account: side === 'long' ? longPortfolio : shortPortfolio };
}

/** Decode Percolator RefreshLeg (op 10) into its validated fields, supporting compiled message privileges. */
export function decodeRefreshLeg(i: Ix): PercolatorRefresh | null {
  try {
    if (i.programId !== CORE || typeof i.dataB64 !== 'string' || Buffer.from(i.dataB64, 'base64').toString('base64') !== i.dataB64) return null;
    const b = Buffer.from(i.dataB64, 'base64'), keys = i.keys;
    if (b.length !== 2 || b[0] !== 10 || b[1]! > 2) return null;
    if (!isFixedAccount(keys, 0, true, DEX) || !isFixedAccount(keys, 1, true)) return null;
    const market = symbolFor(keys[1]!.pubkey);
    if (!market || !hasPrivileges(keys, 2, false, true)) return null;
    if (b[1] === 1) {
      if (keys.length !== 4 || !hasPrivileges(keys, 3, true, false)) return null;
      return { mode: 'forceHaircut', market, account: keys[2]!.pubkey, owner: keys[3]!.pubkey };
    }
    if (keys.length !== 3) return null;
    return { mode: b[1] === 0 ? 'refresh' : 'probeBankrupt', market, account: keys[2]!.pubkey };
  } catch { return null; }
}

function decodeCore(i: Ix, counterparty?: string): DecodedAction | null {
  try {
    if (typeof i.dataB64 !== 'string' || Buffer.from(i.dataB64, 'base64').toString('base64') !== i.dataB64) return null;
    const b = Buffer.from(i.dataB64, 'base64'), keys = i.keys;
    const at = (n: number, signer: boolean, writable: boolean, address?: string) => hasPrivileges(keys, n, signer, writable, address);
    const fixed = (n: number, writable: boolean, address?: string) => isFixedAccount(keys, n, writable, address);
    if (i.programId === SYSTEM) {
      if (b.length !== 52 || keys.length !== 2 || b.readUInt32LE(0) !== 0 || b.readBigUInt64LE(12) !== 976n || addressAt(b, 20) !== CORE || !at(0, true, true) || !at(1, true, true)) return null;
      return { kind: 'account.create', detail: `Percolator portfolio ${keys[1]!.pubkey}; rent ${b.readBigUInt64LE(4)} lamports` };
    }
    if (i.programId !== CORE) return null;
    if (b.length === 1 && b[0] === 19 && keys.length === 3 && at(0, false, true) && at(1, true, false) && at(2, false, true) &&
      keys[0]!.pubkey !== keys[1]!.pubkey && keys[0]!.pubkey !== keys[2]!.pubkey) {
      return { kind: 'perp.account', venue: 'percolator', op: 'close', account: keys[0]!.pubkey };
    }
    if (!fixed(0, true, DEX)) return unknown(i);
    if (b.length === 1 && b[0] === 5 && keys.length === 3 && at(1, false, true) && at(2, true, false)) {
      return { kind: 'perp.account', venue: 'percolator', op: 'create', account: keys[1]!.pubkey };
    }
    if (b.length === 9 && (b[0] === 6 || b[0] === 7) && keys.length === 7 && at(1, false, true) && at(2, true, false) &&
      at(3, false, true, tokenAccount(keys[2]!.pubkey)) && fixed(4, false, USDC) && fixed(5, true, DEX_VAULT) && fixed(6, false, TOKEN)) {
      return { kind: 'perp.collateral', venue: 'percolator', direction: b[0] === 6 ? 'deposit' : 'withdraw', asset: ASSET, amount: decimal(b.readBigUInt64LE(1)), account: keys[1]!.pubkey };
    }
    if (b.length === 18 && b[0] === 11 && (b[1] === 0 || b[1] === 1) && keys.length === 6 && fixed(1, true) && symbolFor(keys[1]!.pubkey) &&
      at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false) && b.readBigUInt64LE(2) > 0n && b.readBigUInt64LE(10) > 0n) {
      const oriented = orientBilateral(keys, counterparty);
      if (!oriented) return unknown(i);
      return { kind: b[1] === 0 ? 'perp.open' : 'perp.close', venue: 'percolator', market: symbolFor(keys[1]!.pubkey)!, side: oriented.side,
        sizeBase: decimal(b.readBigUInt64LE(2)), limitPrice: decimal(b.readBigUInt64LE(10)), settle: 'sync', account: oriented.account };
    }
    if (b.length === 20 && b[0] === 23 && b[1] === 1 && (b[2] === 0 || b[2] === 1) && (b[3] === 0 || b[3] === 1) && keys.length >= 7 &&
      at(1, false, true) && at(2, true, false) && fixed(3, true, LP) && fixed(4, false, MATCHER) && fixed(5, true, AMM_CTX) && fixed(6, true) &&
      symbolFor(keys[6]!.pubkey) && keys.slice(7).every(k => !k.isSigner) && new Set(keys.map(k => k.pubkey)).size === keys.length &&
      b.readBigUInt64LE(4) > 0n && b.readBigUInt64LE(12) > 0n) {
      // CLOSE's direction bit names the position side being reduced, not buy/sell.
      return { kind: b[2] === 0 ? 'perp.open' : 'perp.close', venue: 'percolator', market: symbolFor(keys[6]!.pubkey)!,
        side: b[3] === 1 ? 'long' : 'short', sizeBase: decimal(b.readBigUInt64LE(4)), limitPrice: decimal(b.readBigUInt64LE(12)),
        settle: 'sync', account: keys[1]!.pubkey };
    }
    // RefreshLeg (op 10, parsed by decodeRefreshLeg), NETTED, baskets and unsupported ops remain lossless unknown under frozen DecodedAction.
    return unknown(i);
  } catch { return null; }
}

export const decode: PerpsVenue['decode'] = i => decodeCore(i);

/** Bind the configured proof counterparty, so the displayed bilateral side belongs to the vault. */
export function bilateralDecoder(counterparty: string): PerpsVenue['decode'] {
  return i => decodeCore(i, counterparty);
}

export const explainError: PerpsVenue['explainError'] = code => {
  if ([106, 122, 300, 301, 302, 604, 606].includes(code)) return 'staleOracle';
  if (code === 600) return 'venueRefusesFill';
  if (code === 130) return 'priceBandPassed';
  if (code === 107) return 'insufficientFunds';
  if ([100, 101, 102, 103, 104, 105, 115].includes(code)) return 'programError';
  return null;
};
