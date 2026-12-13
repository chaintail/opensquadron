import { HedgeRequestSchema } from '@opensquadron/contracts';
import type { AccountInfo, Address, Ctx, HedgeRequest, PerpMarket, PerpMarketSide, PerpPosition, PerpQuote, PerpsVenue, PerpSymbol, Reading, VenueStatus } from '@opensquadron/contracts';
import { add, calculateLeverage, subtract } from '@opensquadron/risk';
import { JUPITER_CUSTODIES, JUPITER_POOL_CUSTODY_PINS, JUPITER_POOL, JUPITER_PROGRAM_ID } from '../pins.ts';
import { decodeCustody, decodePool, decodePosition, decodePrice, positionPda } from './accounts.ts';
import type { Custody } from './accounts.ts';
import { BPS, RATE, USD, borrowFee, ceilDiv, exact, fees, hourlyBorrow, liquidationPrice, max, min, pnl, usd6 } from './math.ts';

const symbols: PerpSymbol[] = ['SOL', 'BTC', 'ETH'];
function required(a: AccountInfo | null | undefined, address: Address): AccountInfo {
  if (!a || a.address !== address) throw new Error(`Missing or mismatched account: ${address}`);
  return a;
}
function nowSec(c: Ctx) {
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  return BigInt(Math.floor(c.now / 1000));
}
async function snapshot(c: Ctx) {
  nowSec(c);
  const poolAccount = required(await c.rpc.getAccount(JUPITER_POOL), JUPITER_POOL);
  const pool = decodePool(poolAccount);
  for (const pin of JUPITER_POOL_CUSTODY_PINS) if (!pool.custodies.includes(pin)) throw new Error(`Custody pin missing from pool: ${pin}`);
  const accounts = await c.rpc.getAccounts(pool.custodies, { minContextSlot: poolAccount.slot });
  if (accounts.length !== pool.custodies.length) throw new Error('Incomplete custody response');
  const custodies = new Map(pool.custodies.map((address, i) => [address, decodeCustody(required(accounts[i], address))]));
  const pricedCustodies = [...custodies.values()].filter(a => Object.values(JUPITER_CUSTODIES).some(pin => pin === a.address));
  const oracles = pricedCustodies.map(custody => custody.dovesAgOracle);
  const oracleAccounts = await c.rpc.getAccounts(oracles, { minContextSlot: Math.max(poolAccount.slot, ...accounts.map(a => a!.slot)) });
  const marks = new Map<Address, Reading<string>>();
  if (oracleAccounts.length !== oracles.length) throw new Error('Incomplete oracle response');
  for (const [i, custody] of pricedCustodies.entries()) {
    const a = required(oracleAccounts[i], custody.dovesAgOracle), feed = decodePrice(a);
    if (feed.mint !== custody.mint) throw new Error('Oracle mint mismatch');
    const maxAge = Math.min(custody.maxPriceAgeSec, feed.maxPriceAgeSec ?? custody.maxPriceAgeSec);
    const milliseconds = feed.timestamp * 1000n;
    if (milliseconds < 0n || milliseconds > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid oracle timestamp');
    const sourceAt = Number(milliseconds);
    const value = feed.expo <= 0 ? exact(feed.price, -feed.expo) : (feed.price * 10n ** BigInt(feed.expo)).toString();
    marks.set(custody.address, { value, source: 'jupiter', endpoint: c.rpc.endpoint, observedAt: c.now,
      sourceAt, slot: a.slot, stale: c.now - sourceAt > maxAge * 1000 || sourceAt > c.now + 5000 });
  }
  return { pool, custodies, marks };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
function custody(s: Snapshot, a: Address): Custody {
  const result = s.custodies.get(a); if (!result) throw new Error(`Unknown custody: ${a}`); return result;
}
function mark(s: Snapshot, a: Address) {
  const result = s.marks.get(a); if (!result) throw new Error(`Missing custody price: ${a}`); return result;
}
function markRaw(reading: Reading<string>) {
  // Oracle decimals beyond USD6 are truncated once at the protocol boundary.
  const [whole, fraction = ''] = reading.value.split('.');
  const result = BigInt(whole!) * USD + BigInt(fraction.slice(0, 6).padEnd(6, '0'));
  if (result <= 0n) throw new Error('Oracle below USD precision');
  return result;
}
function carry(collateral: Custody) { return exact(-hourlyBorrow(collateral) * 8760n * 100n, 9); }
function capacity(s: Snapshot, market: Custody, collateral: Custody, side: 'long' | 'short') {
  const position = market.maxPositionSizeUsd;
  const global = side === 'short' ? max(0n, market.pricing.maxGlobalShortSizes - market.assets.globalShortSizes)
    : market.pricing.maxGlobalLongSizes;
  const liquidity = max(0n, collateral.assets.owned - collateral.assets.locked) * markRaw(mark(s, collateral.address))
    / 10n ** BigInt(collateral.decimals);
  return min(position, min(global, liquidity));
}
async function markets(c: Ctx): Promise<PerpMarket[]> {
  const s = await snapshot(c), collateral = custody(s, JUPITER_CUSTODIES.USDC);
  return symbols.map(symbol => {
    const a = custody(s, JUPITER_CUSTODIES[symbol]), reading = mark(s, a.address);
    const sides = ([
      { side: 'long', collateral: a },
      { side: 'short', collateral },
      { side: 'short', collateral: custody(s, JUPITER_CUSTODIES.USDT) },
    ] satisfies { side: 'long' | 'short'; collateral: Custody }[]).map(({ side, collateral: backing }): PerpMarketSide => {
      const collateralMark = mark(s, backing.address);
      return { side, collateral: { mint: backing.mint, decimals: backing.decimals },
        feeBps: Number(a.increasePositionBps), carryAprPct: { ...collateralMark, value: carry(backing) },
        maxSizeUsd: exact(capacity(s, a, backing, side)), maxSizeBasis: side === 'short' ? 'remaining' : 'configured',
        minCollateral: { state: 'unknown' },
        active: a.permissions.increase && backing.permissions.increase && !reading.stale && !collateralMark.stale };
    });
    return { venue: 'jupiter', symbol, mark: reading, feeBps: Number(a.increasePositionBps),
      carryAprPct: { ...reading, value: carry(collateral) }, maxSizeUsd: exact(capacity(s, a, collateral, 'short')),
      minCollateralUsd: '0', minCollateral: { state: 'unknown' }, sides, maxLeverage: exact(a.pricing.maxLeverage, 4),
      active: a.permissions.increase && collateral.permissions.increase && !reading.stale && !mark(s, collateral.address).stale };
  });
}
async function quote(c: Ctx, request: HedgeRequest): Promise<PerpQuote> {
  const r = HedgeRequestSchema.parse(request), s = await snapshot(c), time = nowSec(c);
  const market = custody(s, JUPITER_CUSTODIES[r.symbol]);
  const collateral = r.side === 'long' ? market : custody(s, JUPITER_CUSTODIES.USDC);
  const price = mark(s, market.address), collateralPrice = mark(s, collateral.address);
  if (price.stale || collateralPrice.stale) throw new Error('Oracle price is stale');
  if (!market.permissions.increase || !collateral.permissions.increase) throw new Error('Position increases are disabled');
  const size = usd6(r.notionalUsd), margin = usd6(r.collateralUsd), entry = markRaw(price);
  if (size === 0n || margin === 0n) throw new Error('Size and collateral must be positive');
  if (size > capacity(s, market, collateral, r.side)) throw new Error('Position exceeds custody capacity');
  const fee = fees(market, size, true, time).feeUsd;
  if (market.pricing.maxLeverage === 0n || margin <= fee || margin - fee < ceilDiv(size * BPS, market.pricing.maxLeverage))
    throw new Error('Collateral is below the leverage requirement after fees');
  // The limit rounds inward, inside the slippage band, which is the bound the write builders check exactly.
  const limit = r.side === 'long' ? entry * (BPS + BigInt(r.maxSlippageBps)) / BPS
    : ceilDiv(entry * (BPS - BigInt(r.maxSlippageBps)), BPS);
  if (limit <= 0n) throw new Error('Price band must be positive');
  const projected = { side: r.side, price: entry, sizeUsd: size, collateralUsd: margin - fee,
    cumulativeInterestSnapshot: collateral.fundingRateState.cumulativeInterestRate };
  const liq = liquidationPrice(projected, market, collateral);
  const warnings = [
    'Jupiter keepers fill requests after execution; this quote does not guarantee a fill.',
    'Minimum collateral is unverified; the market minimum of 0 denotes unavailable data.',
    'Liquidation price follows the IDL reference estimate; accrued interest and fill fees can change it.',
  ];
  if (r.side === 'long') warnings.push('Aggregate long headroom is unavailable; the quote checks the configured cap and available collateral liquidity.');
  if (collateral.minInterestFeeBps > 0n) warnings.push(`A minimum interest fee of ${collateral.minInterestFeeBps} bps can apply after ${collateral.minInterestFeeGracePeriodSeconds} seconds.`);
  return { venue: 'jupiter', request: r, sizeBase: exact(size * 10n ** 18n / entry, 18), expectedPrice: exact(entry),
    limitPrice: exact(limit), feeUsd: exact(fee), carryAprPct: carry(collateral), liquidationPrice: exact(liq), warnings, observedAt: c.now };
}
/** Timing is gathered from the very same feeds used in the valuation. A vault with no open
 * positions contributes no marks. The request time never substitutes for an oracle timestamp. */
export interface JupiterPositionRead {
  positions: PerpPosition[];
  observedAt: number;
  sourceAt?: number;
}

async function readPositions(c: Ctx, vault: Address, includeMint: boolean): Promise<JupiterPositionRead> {
  const s = await snapshot(c), addresses: Address[] = [];
  for (const symbol of symbols) {
    const a = JUPITER_CUSTODIES[symbol];
    addresses.push(positionPda(vault, a, a, 'long')[0], positionPda(vault, a, JUPITER_CUSTODIES.USDC, 'short')[0],
      positionPda(vault, a, JUPITER_CUSTODIES.USDT, 'short')[0]);
  }
  const accounts = await c.rpc.getAccounts(addresses);
  if (accounts.length !== addresses.length) throw new Error('Incomplete position response');
  const output: PerpPosition[] = [];
  const sourceTimes: number[] = [];
  for (const [i, a] of accounts.entries()) {
    if (!a) continue;
    required(a, addresses[i]!);
    const p = decodePosition(a);
    if (p.owner !== vault) throw new Error('Position owner mismatch');
    // Closed historical positions and an unfilled request's zero-size Position are not open exposure.
    if (p.sizeUsd === 0n) continue;
    const symbol = symbols.find(symbol => JUPITER_CUSTODIES[symbol] === p.custody);
    if (!symbol) throw new Error('Unsupported position market');
    const market = custody(s, p.custody), collateral = custody(s, p.collateralCustody);
    const reading = mark(s, market.address), collateralReading = mark(s, collateral.address);
    for (const price of [reading, collateralReading]) {
      if (price.stale || (price.sourceAt !== undefined && price.sourceAt > c.now)) throw new Error('Oracle price is stale');
      if (price.sourceAt !== undefined) sourceTimes.push(price.sourceAt);
    }
    const current = markRaw(reading), unrealized = pnl(p, current), interest = borrowFee(p, collateral, nowSec(c));
    const equity = BigInt(subtract(add(p.collateralUsd.toString(), unrealized.toString()), interest.toString()));
    const closeFee = fees(market, p.sizeUsd, false, nowSec(c)).feeUsd;
    if (market.pricing.maxLeverage === 0n || p.price === 0n) throw new Error('Invalid position leverage or price');
    const maintenance = ceilDiv(p.sizeUsd * BPS, market.pricing.maxLeverage) + closeFee;
    output.push({ venue: 'jupiter', symbol, side: p.side, account: a.address, owner: vault,
      ...(includeMint ? { collateralMint: collateral.mint } : {}),
      sizeBase: exact(p.sizeUsd * 10n ** 18n / p.price, 18), notionalUsd: exact(p.sizeUsd), entryPrice: exact(p.price),
      markPrice: exact(current), collateralUsd: exact(p.collateralUsd), unrealizedPnlUsd: exact(unrealized),
      accruedFeesUsd: exact(interest), closeFeeUsd: exact(closeFee), equityUsd: exact(equity),
      liquidationPrice: exact(liquidationPrice(p, market, collateral)),
      leverage: equity > 0n ? calculateLeverage(exact(p.sizeUsd), exact(equity), { places: 6, rounding: 'ceil' }) : '0',
      health: maintenance > 0n ? exact(max(0n, equity) * USD / maintenance) : '0' });
  }
  const complete = output.length > 0 && sourceTimes.length === 2 * output.length;
  return { positions: output, observedAt: c.now, ...(complete ? { sourceAt: Math.min(...sourceTimes) } : {}) };
}

async function positions(c: Ctx, vault: Address): Promise<PerpPosition[]> {
  return (await readPositions(c, vault, false)).positions;
}

function positionsWithEvidence(c: Ctx, vault: Address): Promise<JupiterPositionRead> {
  return readPositions(c, vault, true);
}

async function status(c: Ctx): Promise<VenueStatus> {
  const pins = { program: JUPITER_PROGRAM_ID, pool: JUPITER_POOL, ...JUPITER_CUSTODIES,
    ...Object.fromEntries(JUPITER_POOL_CUSTODY_PINS.map((address, i) => [`custody${i}`, address])) };
  try {
    const s = await snapshot(c), all = [...s.custodies.values()].filter(a => [JUPITER_CUSTODIES.SOL, JUPITER_CUSTODIES.BTC, JUPITER_CUSTODIES.ETH, JUPITER_CUSTODIES.USDC].some(pin => pin === a.address));
    const fresh = all.every(a => !mark(s, a.address).stale);
    const tradable = fresh && all.every(a => a.permissions.increase), closePath = fresh && all.every(a => a.permissions.decrease);
    return { ok: true, tradable, closePath, pins, reasons: [
      ...(!fresh ? ['Oracle price is stale.'] : []),
      ...(!all.every(a => a.permissions.increase) ? ['Position increases are disabled.'] : []),
      ...(!all.every(a => a.permissions.decrease) ? ['Position decreases are disabled.'] : []),
      'Keeper execution is asynchronous; live keeper proof is tracked by G-J1.',
    ] };
  } catch (error) {
    return { ok: false, tradable: false, closePath: false, pins,
      reasons: [error instanceof Error ? error.message : 'Jupiter state could not be read.'] };
  }
}
/** The optional projection method extends the read adapter while preserving the venue contract. */
export function createJupiterReader(): Pick<PerpsVenue, 'markets' | 'quote' | 'positions' | 'status'> & {
  positionsWithEvidence: typeof positionsWithEvidence;
} {
  return { markets, quote, positions, status, positionsWithEvidence };
}
