import type { BuildEnv, InnerPlan, PerpsVenue } from '@opensquadron/contracts';
import { BuildEnvSchema, PerpPositionSchema, PerpQuoteSchema } from '@opensquadron/contracts';
import { custodyMetadata, positionState, verifiedAccounts } from './accounts.ts';
import { decode } from './decode.ts';
import { CUSTODIES, CUSTODY_MINTS, DECREASE, INCREASE, USDC, USDC_CUSTODY, USDT, USDT_CUSTODY, atoms, bps, counter, decimal, positionAddress, requestIx, u64 } from './wire.ts';
import { Buffer } from './bytes.ts';

function env(e: BuildEnv): bigint {
  BuildEnvSchema.parse(e);
  if (!e.vault || !e.transactionPda) throw new Error('Missing build environment');
  return counter(e.transactionIndex);
}
function positive(value: bigint): bigint { if (value <= 0n) throw new Error('Amount must be positive'); return value; }
function plan(ix: ReturnType<typeof requestIx>, e: BuildEnv, limit: bigint, reference: bigint, bandBps: number): InnerPlan {
  const action = decode(ix);
  if (!action) throw new Error('Unsupported Jupiter request');
  // Decimal strings and instruction bytes are copied into the plan; no later quote refresh mutates them.
  return { vaultIndex: e.vaultIndex, instructions: [ix], lookupTables: [], ephemeralSigners: 0, actions: [action],
    priceBand: { limitPrice: decimal(limit), referencePrice: decimal(reference), bandBps } };
}

export const buildOpen: PerpsVenue['buildOpen'] = async (c, q, e) => {
  PerpQuoteSchema.parse(q);
  if (q.venue !== 'jupiter') throw new Error('Wrong venue');
  const index = env(e), slippage = bps(q.request.maxSlippageBps);
  const custody = CUSTODIES[q.request.symbol], side = q.request.side;
  const collateral = side === 'short' ? USDC_CUSTODY : custody;
  const reference = positive(atoms(q.expectedPrice)), limit = positive(atoms(q.limitPrice));
  // Check the frozen quote against its explicit band, using integer cross-products without rounding.
  if ((side === 'long' && (limit < reference || limit * 10000n > reference * (10000n + slippage))) ||
      (side === 'short' && (limit > reference || limit * 10000n < reference * (10000n - slippage)))) throw new Error('Limit price outside quoted band');
  let mint = USDC, tokenDelta = positive(atoms(q.request.collateralUsd));
  if (side === 'long') {
    const [account] = await verifiedAccounts(c, [custody]);
    if (!account) throw new Error('Missing collateral custody');
    const meta = custodyMetadata(account);
    if (meta.mint !== CUSTODY_MINTS[q.request.symbol]) throw new Error('Collateral custody mint differs from the pinned mint');
    if (meta.decimals !== (q.request.symbol === 'SOL' ? 9 : 8)) throw new Error('Unsupported collateral precision');
    mint = meta.mint;
    // Adapter conversion from USD6 to native collateral atoms, explicitly rounded down.
    tokenDelta = positive(tokenDelta * 10n ** BigInt(meta.decimals) / reference);
    u64(tokenDelta);
  }
  const position = positionAddress(e.vault, custody, collateral, side);
  const data = Buffer.concat([INCREASE, u64(positive(atoms(q.request.notionalUsd))), u64(tokenDelta),
    Buffer.from([side === 'long' ? 1 : 2]), u64(limit), Buffer.from([0]), u64(index)]);
  return plan(requestIx(e.vault, position, custody, collateral, mint, index, true, data), e, limit, reference, q.request.maxSlippageBps);
};

export const buildClose: PerpsVenue['buildClose'] = async (c, p, fraction, maxSlippageBps, e) => {
  PerpPositionSchema.parse(p);
  if (p.venue !== 'jupiter' || p.owner !== e.vault || !Object.hasOwn(CUSTODIES, p.symbol)) throw new Error('Position does not belong to this vault and venue');
  const index = env(e), slip = bps(maxSlippageBps);
  // Fractions are rational decimal strings; retain their precision instead of converting to a float.
  if (!/^(0|1)(\.[0-9]+)?$/.test(fraction)) throw new Error('Invalid close fraction');
  const [whole, digits = ''] = fraction.split('.');
  const denominator = 10n ** BigInt(digits.length), numerator = BigInt(whole!) * denominator + BigInt(digits || '0');
  if (numerator <= 0n || numerator > denominator) throw new Error('Close fraction must be in (0, 1]');
  const custody = CUSTODIES[p.symbol as keyof typeof CUSTODIES];
  const shortCandidates = [[USDC_CUSTODY, USDC], [USDT_CUSTODY, USDT]] as const;
  const matchedShort = p.side === 'short'
    ? shortCandidates.find(([cAddr]) => positionAddress(e.vault, custody, cAddr, 'short') === p.account)
    : undefined;
  const collateral = p.side === 'short' ? (matchedShort?.[0] ?? USDC_CUSTODY) : custody;
  const expectedMint = p.side === 'short' ? (matchedShort?.[1] ?? USDC) : CUSTODY_MINTS[p.symbol as keyof typeof CUSTODIES];
  if (positionAddress(e.vault, custody, collateral, p.side) !== p.account) throw new Error('Position PDA mismatch');
  const [positionAccount, custodyAccount] = await verifiedAccounts(c, [p.account, collateral]);
  if (!positionAccount || !custodyAccount) throw new Error('Missing position or collateral custody');
  const state = positionState(positionAccount), meta = custodyMetadata(custodyAccount);
  if (meta.mint !== expectedMint) throw new Error('Collateral custody mint differs from the pinned mint');
  if (state.owner !== e.vault || state.side !== p.side) throw new Error('Position identity mismatch');
  const entire = numerator === denominator;
  // Partial size is rounded down at the on-chain USD6 boundary. Full closes use entirePosition.
  const size = entire ? 0n : positive(state.size * numerator / denominator);
  const reference = positive(atoms(p.markPrice));
  // Buy-to-close shorts round the upper bound down; sell-to-close longs round the lower bound up.
  const limit = positive(p.side === 'short' ? reference * (10000n + slip) / 10000n : (reference * (10000n - slip) + 9999n) / 10000n);
  const data = Buffer.concat([DECREASE, u64(0n), u64(size), u64(limit), Buffer.from([0, 1, entire ? 1 : 0]), u64(index)]);
  return plan(requestIx(e.vault, p.account, custody, collateral, meta.mint, index, false, data), e, limit, reference, maxSlippageBps);
};

export const buildOuterPrelude: PerpsVenue['buildOuterPrelude'] = async () => ({ instructions: [], lookupTables: [], computeUnitLimit: 300000 });
