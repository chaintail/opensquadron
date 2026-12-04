import { HedgeRequestSchema } from '@opensquadron/contracts';
import type { AccountInfo, Ctx, HedgeRequest, PerpMarket, PerpPosition, PerpQuote, PerpsVenue, Reading, VenueStatus } from '@opensquadron/contracts';
import { divide, multiply } from '@opensquadron/risk';
import { ADL_ONE, BPS_DEN, PORTFOLIO_SIZE, POS_SCALE, SIDE, STATUS, TRADE_MODE } from '../../vendor/constants.ts';
import { oracleAmmQuote, parsePortfolio } from '../../vendor/parsers.ts';
import { legEffQty, legNotional, portfolioState, unsettledPnl } from '../../vendor/settlement.ts';
import type { LegState, PflState } from '../../vendor/settlement.ts';
import * as pins from '../pins.ts';
import { atoms, exact, initialMargin, liquidationPrice, marginAt, ratio } from './math.ts';
import { closePath, data, ownerKey, required, snapshot, ramping } from './state.ts';
import type { Snapshot } from './state.ts';

type Priced = Snapshot['markets'][number];
/** Annualised current funding rate; funding and ADL stay frozen in the price estimate. */
function carry(p: Priced) {
  const cfg = p.market.fundingCfg;
  if (cfg === 0n) return '0';
  const base = cfg & 0xffffn, deadband = cfg >> 16n & 0xffffn, cap = (cfg >> 32n & 0xffffn) * 100n;
  const prem = p.market.premiumEwma === 0n ? 0n : p.market.premiumE6;
  const clamp = (v: bigint, low: bigint, high: bigint) => v < low ? low : v > high ? high : v;
  const rate8h = clamp(prem + clamp(base - prem, -deadband, deadband), -cap, cap);
  return multiply(exact(rate8h), '109500'); // 3 periods/day * 365 days/year * 100 percent
}
function reading(c: Ctx, p: Priced, value: string): Reading<string> {
  return { value, source: 'percolator', observedAt: c.now, slot: p.account.slot, endpoint: c.rpc.endpoint, stale: p.stale };
}
function stateMap(s: Snapshot) { return new Map(s.markets.map(m => [m.account.address, m.state])); }
function validatePortfolio(a: AccountInfo, owner?: string) {
  required(a, a.address, pins.PERCOLATOR_PROGRAM_ID);
  const p = parsePortfolio(data(a));
  if (p.dex.toBase58() !== pins.PERCOLATOR_DEX || (owner !== undefined && p.owner.toBase58() !== owner)) throw new Error('Portfolio ownership mismatch');
  if (p.legCount !== p.legs.length || p.legs.some(l => l.side !== SIDE.FLAT && l.side !== SIDE.LONG && l.side !== SIDE.SHORT)) throw new Error('Invalid portfolio legs');
  return portfolioState(a.address, data(a));
}
async function markets(c: Ctx): Promise<PerpMarket[]> {
  const s = await snapshot(c);
  return s.markets.map(p => ({ venue: 'percolator', symbol: p.symbol, mark: reading(c, p, exact(p.market.markPrice)),
    feeBps: Number(p.market.tradeFeeBps), carryAprPct: reading(c, p, carry(p)),
    maxSizeUsd: exact(p.feedSlot.maxFillQty * p.market.markPrice / POS_SCALE),
    minCollateralUsd: exact(p.market.minMm), maxLeverage: ratio(BPS_DEN, p.market.imBps),
    active: p.market.status === STATUS.ACTIVE && !p.stale }));
}
async function status(c: Ctx): Promise<VenueStatus> {
  const s = await snapshot(c), reasons: string[] = [];
  const canClose = s.markets.every(p => closePath(p.market, s.amm, s.lp, s.slot, 'short'));
  if (!canClose) reasons.push('The AMM refuses inventory-increasing closes while its market is ramping or paused.');
  if (s.markets.some(m => m.stale)) reasons.push('The oracle is stale or unavailable.');
  if (s.markets.some(m => m.market.status !== STATUS.ACTIVE)) reasons.push('A market is inactive.');
  reasons.push('Trading readiness requires deployment, feed and gate checks from the write adapter.');
  return { ok: !s.markets.some(m => m.stale || m.market.status !== STATUS.ACTIVE), tradable: false, closePath: canClose, reasons,
    pins: { core: pins.PERCOLATOR_PROGRAM_ID, matcher: pins.PERCOLATOR_MATCHER_ID, adapter: pins.PERCOLATOR_ADAPTER_ID,
      dex: pins.PERCOLATOR_DEX, amm: pins.PERCOLATOR_AMM_CTX, lp: pins.PERCOLATOR_LP } };
}
function position(p: PflState, leg: LegState, s: Snapshot): PerpPosition {
  const m = s.markets.find(m => m.account.address === leg.market && m.market.marketId === leg.marketId);
  if (!m) throw new Error('Unknown portfolio market');
  const long = leg.side === SIDE.LONG, adl = long ? m.state.adlLong : m.state.adlShort;
  const k = long ? m.state.kLong : m.state.kShort;
  // K includes funding: this is the equivalent entry at the current ADL, not a fill-history reconstruction.
  const delta = adl > 0n ? (k - leg.entryK) * ADL_ONE / adl : 0n;
  const impliedEntry = m.state.markPrice + (long ? -delta : delta);
  const notional = legNotional(m.state, leg), margin = marginAt(p, leg.index, stateMap(s), s.slot);
  return { venue: 'percolator', symbol: m.symbol, side: long ? 'long' : 'short', account: p.key, owner: p.owner,
    sizeBase: exact(legEffQty(m.state, leg)), notionalUsd: exact(notional), entryPrice: exact(impliedEntry > 0n ? impliedEntry : 0n),
    markPrice: exact(m.state.markPrice), collateralUsd: exact(p.capital + leg.lockedMm),
    unrealizedPnlUsd: exact(leg.posPnl + unsettledPnl(m.state, leg)),
    liquidationPrice: exact(liquidationPrice(p, leg, stateMap(s), s.slot)),
    leverage: ratio(notional, margin.equity), health: ratio(margin.equity, margin.mm) };
}
async function positions(c: Ctx, vault: string): Promise<PerpPosition[]> {
  const owner = ownerKey(vault);
  const accounts = await c.rpc.getProgramAccounts(pins.PERCOLATOR_PROGRAM_ID, [{ dataSize: PORTFOLIO_SIZE },
    { memcmp: { offset: 24, bytesB58: pins.PERCOLATOR_DEX } }, { memcmp: { offset: 56, bytesB58: owner } }]);
  const portfolios = accounts.map(a => validatePortfolio(a, owner));
  if (new Set(accounts.map(a => a.address)).size !== accounts.length) throw new Error('Duplicate portfolio response');
  if (portfolios.length === 0) return [];
  const floor = Math.max(...accounts.map(a => a.slot));
  const s = await snapshot(c, floor);
  return portfolios.flatMap(p => p.legs.filter(l => l.side !== SIDE.FLAT && l.rawBasis > 0n).map(l => position(p, l, s)));
}
async function quote(c: Ctx, request: HedgeRequest): Promise<PerpQuote> {
  const r = HedgeRequestSchema.parse(request), s = await snapshot(c), p = s.markets.find(m => m.symbol === r.symbol);
  if (!p) throw new Error('Market is not supported');
  if (p.stale || !p.feed) throw new Error(`Oracle unavailable: ${p.feedError ?? 'stale market'}`);
  if (p.market.status !== STATUS.ACTIVE) throw new Error('Market is inactive');
  if (!Number.isSafeInteger(r.maxSlippageBps) || r.maxSlippageBps >= 10000) throw new Error('Invalid slippage');
  const notional = atoms(r.notionalUsd), collateral = atoms(r.collateralUsd);
  if (notional <= 0n || collateral <= 0n) throw new Error('Size and collateral must be positive');
  const qty = notional * POS_SCALE / p.market.markPrice;
  if (qty === 0n) throw new Error('Size is below one position atom');
  const q = oracleAmmQuote(s.amm, s.lp, { mode: TRADE_MODE.NETTED, takerIsLong: r.side === 'long', marketId: p.market.marketId,
    maxQty: qty, markPrice: p.market.markPrice, maxMoveBps: p.market.maxMoveBps,
    isRamping: ramping(p.market, s.slot),
    feed: p.feed, slot: s.slot, lpLegFresh: true, rev: pins.PERCOLATOR_ROUND.matcherRevision });
  const rawSide = r.side === 'long' ? p.market.rawBasisLong : p.market.rawBasisShort;
  const oiSide = r.side === 'long' ? p.market.oiLong : p.market.oiShort;
  if (rawSide > 0n && oiSide === 0n) throw new Error('The ADL side is wiped out');
  const basis = rawSide === 0n || rawSide === oiSide ? q.fillQty : (q.fillQty * rawSide + oiSide - 1n) / oiSide;
  const priceNotional = (q.fillQty * p.market.markPrice + POS_SCALE - 1n) / POS_SCALE;
  const fee = BigInt(divide(multiply(priceNotional.toString(), p.market.tradeFeeBps.toString()), BPS_DEN.toString(), { places: 0, rounding: 'ceil' }));
  const k = r.side === 'long' ? p.market.kLong : p.market.kShort;
  // The program transfers the spread immediately between capitals, then stores the current K.
  const priceDiff = q.execPrice - p.market.markPrice;
  const spreadMagnitude = (q.fillQty * (priceDiff < 0n ? -priceDiff : priceDiff) + POS_SCALE - 1n) / POS_SCALE;
  const paysSpread = r.side === 'long' ? priceDiff > 0n : priceDiff < 0n;
  const spread = paysSpread ? spreadMagnitude : -spreadMagnitude;
  const entryK = k;
  const leg: LegState = { index: 0, side: r.side === 'long' ? SIDE.LONG : SIDE.SHORT, market: p.account.address, marketId: p.market.marketId,
    rawBasis: basis, entryK, posPnl: 0n, cachedMm: 0n, cachedIm: 0n, lockedMm: 0n, lastRefreshSlot: s.slot, bankruptMark: 0 };
  const portfolio: PflState = { key: '', owner: '', dex: pins.PERCOLATOR_DEX, capital: collateral - fee - spread, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n, legs: [leg] };
  if (collateral <= fee + spread) throw new Error('Collateral is below initial margin after fees');
  const margin = marginAt(portfolio, 0, stateMap(s), s.slot);
  if (collateral <= fee + spread || margin.equity < initialMargin(p.state, leg)) throw new Error('Collateral is below initial margin after fees');
  const limit = r.side === 'long' ? (q.execPrice * (BPS_DEN + BigInt(r.maxSlippageBps)) + BPS_DEN - 1n) / BPS_DEN
    : q.execPrice * (BPS_DEN - BigInt(r.maxSlippageBps)) / BPS_DEN;
  const warnings = ['The quote assumes the execute prelude refreshes the LP leg; execution can reprice.', 'Liquidation price holds ADL and funding fixed; 0 means no crossing in the supported price range.'];
  if (!closePath(p.market, s.amm, s.lp, s.slot, r.side)) warnings.push('closePath: false — the AMM refuses an inventory-increasing close.');
  if (q.fillQty < qty) warnings.push('The AMM caps this fill below the requested size.');
  return { venue: 'percolator', request: r, sizeBase: exact(q.fillQty), expectedPrice: exact(q.execPrice), limitPrice: exact(limit),
    feeUsd: exact(fee), carryAprPct: carry(p), liquidationPrice: exact(liquidationPrice(portfolio, leg, stateMap(s), s.slot)), warnings, observedAt: c.now };
}
/** Read projections only. The write adapter composes these methods into PerpsVenue. */
export function createPercolatorReader(): Pick<PerpsVenue, 'markets' | 'positions' | 'quote' | 'status'> {
  return { markets, positions, quote, status };
}
