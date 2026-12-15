import type { DecodedAction, PerpsVenue } from '@opensquadron/contracts';
import { CUSTODIES, CUSTODY_MINTS, Cursor, DECREASE, INCREASE, PROGRAM, USDC, USDC_CUSTODY, USDT, USDT_CUSTODY, decimal, positionAddress, requestIx } from './wire.ts';
import { Buffer } from './bytes.ts';

export const decode: PerpsVenue['decode'] = ix => {
  try {
    if (ix.programId !== PROGRAM || ix.keys.length !== 16) return null;
    const b = Buffer.from(ix.dataB64, 'base64');
    if (b.toString('base64') !== ix.dataB64) return null;
    const increase = b.subarray(0, 8).equals(INCREASE);
    if (!increase && !b.subarray(0, 8).equals(DECREASE)) return null;
    const r = new Cursor(b, 8);
    const first = r.uint(), second = r.uint();
    const sideTag = increase ? r.byte() : null;
    const price = r.uint();
    // Swaps/referrals/collateral-only requests are outside this adapter's supported actions.
    if (r.option(() => r.uint()) !== null) return null;
    const entire = increase ? false : r.option(() => r.bool());
    const index = r.uint();
    if (r.offset !== b.length || price === 0n) return null;
    const owner = ix.keys[0]!.pubkey, position = ix.keys[4]!.pubkey;
    const custody = ix.keys[7]!.pubkey, collateral = ix.keys[8]!.pubkey, mint = ix.keys[9]!.pubkey;
    const symbol = (Object.keys(CUSTODIES) as (keyof typeof CUSTODIES)[]).find(s => CUSTODIES[s] === custody);
    if (!symbol) return null;
    const side = (['long', 'short'] as const).find(s => positionAddress(owner, custody, collateral, s) === position);
    if (!side || (increase && sideTag !== (side === 'long' ? 1 : 2))) return null;
    // The request's mint is the collateral custody's mint: USDC or USDT for shorts, the market's own token for longs.
    const shortCollateralValid = (collateral === USDC_CUSTODY && mint === USDC) || (collateral === USDT_CUSTODY && mint === USDT);
    if (side === 'short' ? !shortCollateralValid : (collateral !== custody || mint !== CUSTODY_MINTS[symbol])) return null;
    const expected = requestIx(owner, position, custody, collateral, mint, index, increase, b);
    // Compiled Squads VaultTransactions promote the vault owner (index 0) to writable; all other metas must match strictly.
    if (ix.keys.some((k, i) => k.pubkey !== expected.keys[i]!.pubkey || k.isSigner !== expected.keys[i]!.isSigner || (i === 0 ? (expected.keys[i]!.isWritable && !k.isWritable) : k.isWritable !== expected.keys[i]!.isWritable))) return null;
    if ((increase && (first === 0n || second === 0n)) || (!increase && (first !== 0n || entire === null || (entire ? second !== 0n : second === 0n)))) return null;
    const action: DecodedAction = { kind: increase ? 'perp.open' : 'perp.close', venue: 'jupiter',
      market: symbol, side, limitPrice: decimal(price), settle: 'keeper', account: position };
    if (increase || !entire) action.sizeUsd = decimal(increase ? first : second);
    if (increase) {
      const decimals = side === 'short' ? 6 : symbol === 'SOL' ? 9 : 8;
      const collateralSymbol = side === 'short' ? (mint === USDT ? 'USDT' : 'USDC') : symbol;
      action.collateral = { asset: { mint, symbol: collateralSymbol, decimals }, amount: decimal(second, decimals) };
    }
    return action;
  } catch { return null; }
};

/** 6015 is InvalidArgument in the IDL; this mapping is for the measured unfilled close path. */
export const explainError: PerpsVenue['explainError'] = code => {
  if (code === 6015) return 'notFilledYet';
  if (code === 6033) return 'venueRefusesFill';
  return null;
};
