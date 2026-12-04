import type { DecodedAction, Ix, PerpsVenue } from '@opensquadron/contracts';
import { addressAt, ASSET, CORE, DEX, DEX_VAULT, SYSTEM, TOKEN, USDC, decimal, symbolFor, tokenAccount } from './wire.ts';

const unknown = (i: Ix): DecodedAction => ({ kind: 'unknown', programId: i.programId, accounts: i.keys, dataHex: Buffer.from(i.dataB64, 'base64').toString('hex') });
export const decode: PerpsVenue['decode'] = i => {
  try {
    if (typeof i.dataB64 !== 'string' || Buffer.from(i.dataB64, 'base64').toString('base64') !== i.dataB64) return null;
    const b = Buffer.from(i.dataB64, 'base64'), keys = i.keys;
    const at = (n: number, signer: boolean, writable: boolean, address?: string) => {
      const k = keys[n];
      return !!k && k.isSigner === signer && k.isWritable === writable && (!address || k.pubkey === address);
    };
    if (i.programId === SYSTEM) {
      if (b.length !== 52 || keys.length !== 2 || b.readUInt32LE(0) !== 0 || b.readBigUInt64LE(12) !== 976n || addressAt(b, 20) !== CORE || !at(0, true, true) || !at(1, true, true)) return null;
      return { kind: 'account.create', detail: `Percolator portfolio ${keys[1]!.pubkey}; rent ${b.readBigUInt64LE(4)} lamports` };
    }
    if (i.programId !== CORE) return null;
    if (b.length === 1 && b[0] === 5 && keys.length === 3 && at(0, false, true, DEX) && at(1, false, true) && at(2, true, false)) {
      return { kind: 'perp.account', venue: 'percolator', op: 'create', account: keys[1]!.pubkey };
    }
    if (b.length === 1 && b[0] === 19 && keys.length === 3 && at(0, false, true) && at(1, true, false) && at(2, false, true, keys[1]!.pubkey)) {
      return { kind: 'perp.account', venue: 'percolator', op: 'close', account: keys[0]!.pubkey };
    }
    if (b.length === 9 && (b[0] === 6 || b[0] === 7) && keys.length === 7 && at(0, false, true, DEX) && at(1, false, true) && at(2, true, false) &&
      at(3, false, true, tokenAccount(keys[2]!.pubkey)) && at(4, false, false, USDC) && at(5, false, true, DEX_VAULT) && at(6, false, false, TOKEN)) {
      return { kind: 'perp.collateral', venue: 'percolator', direction: b[0] === 6 ? 'deposit' : 'withdraw', asset: ASSET, amount: decimal(b.readBigUInt64LE(1)), account: keys[1]!.pubkey };
    }
    if (b.length === 18 && b[0] === 11 && (b[1] === 0 || b[1] === 1) && keys.length === 6 && at(0, false, true, DEX) && at(1, false, true) && symbolFor(keys[1]!.pubkey) &&
      at(2, false, true) && at(3, true, false) && at(4, false, true) && at(5, true, false) && b.readBigUInt64LE(2) > 0n && b.readBigUInt64LE(10) > 0n) {
      // A bilateral instruction affects two portfolios equally. The canonical view is its long portfolio.
      return { kind: b[1] === 0 ? 'perp.open' : 'perp.close', venue: 'percolator', market: symbolFor(keys[1]!.pubkey)!, side: 'long',
        sizeBase: decimal(b.readBigUInt64LE(2)), limitPrice: decimal(b.readBigUInt64LE(10)), settle: 'sync', account: keys[2]!.pubkey };
    }
    // NETTED can open, close, transfer or flip exposure. The frozen contract has no trade action.
    // Preserve the bytes as unknown rather than mislabelling a buy as a guaranteed close.
    // RefreshLeg and unsupported core ops also remain visible to the general decoder.
    return unknown(i);
  } catch { return null; }
};

/** Bind the configured proof counterparty, so the displayed bilateral side belongs to the vault. */
export function bilateralDecoder(counterparty: string): PerpsVenue['decode'] {
  return i => {
    const action = decode(i);
    if (!action || (action.kind !== 'perp.open' && action.kind !== 'perp.close')) return action;
    if (i.keys[2]?.pubkey === counterparty) return { ...action, side: 'short', account: i.keys[4]!.pubkey };
    if (i.keys[4]?.pubkey === counterparty) return action;
    return unknown(i);
  };
}

export const explainError: PerpsVenue['explainError'] = code => {
  if ([106, 122, 300, 301, 302, 604, 606].includes(code)) return 'staleOracle';
  if (code === 600) return 'venueRefusesFill';
  if (code === 130) return 'priceBandPassed';
  if (code === 107) return 'insufficientFunds';
  if ([100, 101, 102, 103, 104, 105, 115].includes(code)) return 'programError';
  return null;
};
