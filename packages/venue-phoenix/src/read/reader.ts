import type { Address, Ctx, Exact, PerpMarket, PerpMarketSide, PerpsVenue, PerpSymbol, Reading, VenueStatus } from '@opensquadron/contracts';
import { abs, compare, divide, multiply, negate, quantize, subtract } from '@opensquadron/risk';
import { PHOENIX_ASSET_IDS, PHOENIX_EMBER_PROGRAM_ID, PHOENIX_EMBER_STATE, PHOENIX_ETERNAL_PROGRAM_ID, PHOENIX_GLOBAL_CONFIG,
  PHOENIX_MARKETS, PHOENIX_PERP_ASSET_MAP, PHOENIX_USDC_MINT } from '../pins.ts';
import { createPhoenixApi } from './api.ts';
import type { FetchFn, PhoenixApi, PhoenixMarketConfig, PhoenixStats } from './api.ts';
import { decodePerpAssetMap } from './chain.ts';
import type { ChainAsset } from './chain.ts';
import { scaled } from './exact.ts';

const SYMBOLS: readonly PerpSymbol[] = ['SOL', 'BTC', 'ETH'];
/** The API mark and the chain mark may differ by this fraction (0.5 percent) before the pair stops agreeing. */
const MARK_TOLERANCE = '0.005';
/** An API reading older than this, or dated in the future, is stale. */
const API_MAX_AGE_MS = 120_000;
const API_FUTURE_SKEW_MS = 5_000;
/** A chain mark set more than this many slots before the read is stale. */
const CHAIN_MAX_AGE_SLOTS = 300n;
const SECONDS_PER_YEAR = '31536000';

export interface PhoenixCheck { name: string; ok: boolean; detail: string }
export interface PhoenixMarketRead {
  symbol: PerpSymbol;
  stats: PhoenixStats;
  config: PhoenixMarketConfig;
  /** The market's entry in the perp asset map, or null when the chain read failed. */
  chain: ChainAsset | null;
  checks: PhoenixCheck[];
  /** True when the chain read exists and every check passed. */
  confirmed: boolean;
  stale: boolean;
}
export interface PhoenixRead {
  markets: PhoenixMarketRead[];
  /** Why the chain read is missing, or null. */
  chainError: string | null;
  chainSlot: number | null;
}

function nowMs(c: Ctx): number {
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  return c.now;
}
function check(name: string, ok: boolean, detail: string): PhoenixCheck { return { name, ok, detail }; }

function compareMarket(symbol: PerpSymbol, stats: PhoenixStats, config: PhoenixMarketConfig, chain: ChainAsset, chainSlot: number): PhoenixCheck[] {
  const checks: PhoenixCheck[] = [];
  const pin = PHOENIX_MARKETS[symbol];
  checks.push(check('market account', chain.marketAccount === pin && config.marketPubkey === pin, `pinned ${pin}, chain ${chain.marketAccount}, API ${config.marketPubkey}`));
  checks.push(check('market terms', chain.assetId === PHOENIX_ASSET_IDS[symbol] && config.assetId === chain.assetId
    && chain.tickSize === config.tickSize && chain.baseLotDecimals === config.baseLotsDecimals,
  `asset ${chain.assetId}/${config.assetId}, tick size ${chain.tickSize}/${config.tickSize}, lot decimals ${chain.baseLotDecimals}/${config.baseLotsDecimals}`));
  const f = chain.funding;
  checks.push(check('funding terms', f.fundingIntervalSeconds === BigInt(config.fundingIntervalSeconds)
    && f.fundingPeriodSeconds === BigInt(config.fundingPeriodSeconds) && f.maxFundingRate === config.maxFundingRatePerInterval,
  `interval ${f.fundingIntervalSeconds}/${config.fundingIntervalSeconds}, period ${f.fundingPeriodSeconds}/${config.fundingPeriodSeconds}, cap ${f.maxFundingRate}/${config.maxFundingRatePerInterval}`));
  const snap = config.snapshot;
  if (!snap) checks.push(check('cumulative funding', false, 'the API gave no funding snapshot to compare'));
  else if (f.startIntervalTimestamp === BigInt(snap.fundingStartIntervalTimestamp))
    checks.push(check('cumulative funding', f.cumulativeFundingRate === snap.cumulativeFundingRate, `chain ${f.cumulativeFundingRate}, API ${snap.cumulativeFundingRate}`));
  else checks.push(check('cumulative funding', f.startIntervalTimestamp > BigInt(snap.fundingStartIntervalTimestamp),
    `chain interval ${f.startIntervalTimestamp}, API interval ${snap.fundingStartIntervalTimestamp}; the intervals differ, so the totals do not compare`));
  const difference = abs(subtract(stats.markPrice, chain.markPrice));
  checks.push(check('mark price', chain.markTicks > 0n && compare(divide(difference, chain.markPrice, { places: 6, rounding: 'ceil' }), MARK_TOLERANCE) <= 0,
    `chain ${chain.markPrice}, API ${stats.markPrice}`));
  const age = BigInt(chainSlot) - chain.markSlot;
  checks.push(check('chain mark age', age >= 0n && age <= CHAIN_MAX_AGE_SLOTS, `${age} slots`));
  // The largest rate the chain allows per interval, as a percent per year, in the same units as the API figure.
  const perInterval = multiply(divide(f.maxFundingRate.toString(), chain.markTicks.toString(), { places: 12, rounding: 'ceil' }), '100');
  const bound = multiply(perInterval, divide(SECONDS_PER_YEAR, f.fundingIntervalSeconds.toString(), { places: 6, rounding: 'ceil' }));
  checks.push(check('funding bound', f.maxFundingRate > 0n && f.fundingIntervalSeconds > 0n && chain.markTicks > 0n && compare(abs(stats.annualizedFundingPct), bound) <= 0,
    `API ${stats.annualizedFundingPct} percent a year, chain limit ${quantize(bound, { places: 4, rounding: 'ceil' })}`));
  return checks;
}

/** Reads the three markets from the API and from the perp asset map and compares them. */
export async function readPhoenix(c: Ctx, api: PhoenixApi): Promise<PhoenixRead> {
  const now = nowMs(c);
  const [stats, configs, chainResult] = await Promise.all([
    api.stats(SYMBOLS), api.markets(SYMBOLS),
    c.rpc.getAccount(PHOENIX_PERP_ASSET_MAP).then((a) => {
      if (!a) throw new Error('The perp asset map account does not exist');
      return decodePerpAssetMap(a);
    }).then((map) => ({ map, error: null as string | null }), (error: unknown) => ({ map: null, error: error instanceof Error ? error.message : 'The perp asset map could not be read' })),
  ]);
  const markets = SYMBOLS.map((symbol): PhoenixMarketRead => {
    const s = stats.get(symbol), config = configs.get(symbol);
    if (!s || !config) throw new Error(`Phoenix API has no ${symbol} market`);
    const chain = chainResult.map?.assets.get(symbol) ?? null;
    const checks = chainResult.map === null ? [check('chain read', false, chainResult.error ?? 'unavailable')]
      : chain === null ? [check('chain read', false, `${symbol} is not in the perp asset map`)]
        : compareMarket(symbol, s, config, chain, chainResult.map.slot);
    const apiStale = now - s.timestampMs > API_MAX_AGE_MS || s.timestampMs > now + API_FUTURE_SKEW_MS;
    if (apiStale) checks.push(check('API age', false, `figures dated ${s.timestampMs}, read at ${now}`));
    const confirmed = chain !== null && checks.every((k) => k.ok);
    return { symbol, stats: s, config, chain, checks, confirmed, stale: apiStale || !confirmed };
  });
  return { markets, chainError: chainResult.error, chainSlot: chainResult.map?.slot ?? null };
}

function reading(c: Ctx, api: PhoenixApi, m: PhoenixMarketRead, value: Exact): Reading<Exact> {
  return { value, source: 'phoenix', observedAt: c.now, sourceAt: m.stats.timestampMs, ...(m.config.snapshot ? { slot: m.config.snapshot.slot } : {}),
    stale: m.stale, endpoint: api.url };
}
function market(c: Ctx, api: PhoenixApi, m: PhoenixMarketRead): PerpMarket {
  const { stats, config } = m;
  const mark = reading(c, api, m, stats.markPrice);
  // A fee of 3.5 basis points is shown as 4: the fee figure is a whole number of basis points and rounds up.
  const feeBps = Number(quantize(multiply(config.takerFee, '10000'), { places: 0, rounding: 'ceil' }));
  const openInterest = config.snapshot?.openInterestBaseLots ?? m.chain?.openInterestBaseLots ?? 0n;
  const headroom = config.openInterestCapBaseLots > openInterest ? config.openInterestCapBaseLots - openInterest : 0n;
  const tier = config.leverageTiers[0];
  const lots = tier !== undefined && tier.maxSizeBaseLots < headroom ? tier.maxSizeBaseLots : headroom;
  const maxSizeUsd = multiply(scaled(lots, config.baseLotsDecimals), stats.markPrice);
  const maxLeverage = config.leverageTiers.reduce<Exact>((best, t) => compare(t.maxLeverage, best) > 0 ? t.maxLeverage : best, '0');
  const active = config.status === 'active' && !m.stale;
  const carry = reading(c, api, m, stats.annualizedFundingPct);
  const collateral = { mint: PHOENIX_USDC_MINT, decimals: 6 };
  const side = (s: 'long' | 'short'): PerpMarketSide => ({ side: s, collateral, feeBps,
    carryAprPct: s === 'short' ? carry : reading(c, api, m, negate(stats.annualizedFundingPct)),
    maxSizeUsd, maxSizeBasis: 'remaining', minCollateral: { state: 'unknown' }, active });
  return { venue: 'phoenix', symbol: m.symbol, mark, feeBps, carryAprPct: carry, maxSizeUsd, minCollateralUsd: '0',
    minCollateral: { state: 'unknown' }, maxLeverage, active, sides: [side('long'), side('short')] };
}

export interface PhoenixReader extends Pick<PerpsVenue, 'markets' | 'status'> {
  /** The markets with every comparison behind them, for the venue table and the live check. */
  read(c: Ctx): Promise<PhoenixRead>;
}
/** Phoenix reads from the public API and chain accounts. Phoenix is never tradable from this reader. */
export function createPhoenixReader(options: { api?: PhoenixApi; fetch?: FetchFn } = {}): PhoenixReader {
  const api = options.api ?? createPhoenixApi(options.fetch ? { fetch: options.fetch } : {});
  const pins: Record<string, Address> = { eternal: PHOENIX_ETERNAL_PROGRAM_ID, ember: PHOENIX_EMBER_PROGRAM_ID, emberState: PHOENIX_EMBER_STATE,
    globalConfig: PHOENIX_GLOBAL_CONFIG, perpAssetMap: PHOENIX_PERP_ASSET_MAP, ...PHOENIX_MARKETS };
  return {
    read: (c) => readPhoenix(c, api),
    async markets(c) { return (await readPhoenix(c, api)).markets.map((m) => market(c, api, m)); },
    async status(c): Promise<VenueStatus> {
      const reasons = ['Phoenix is read-only: trading stays off until the vault gate passes.'];
      try {
        const r = await readPhoenix(c, api);
        for (const m of r.markets) for (const k of m.checks) if (!k.ok) reasons.push(`${m.symbol} ${k.name}: ${k.detail}`);
        for (const m of r.markets) if (m.config.status !== 'active') reasons.push(`${m.symbol} market is ${m.config.status}.`);
        return { ok: r.markets.every((m) => !m.stale && m.config.status === 'active'), tradable: false, closePath: false, reasons, pins };
      } catch (error) {
        return { ok: false, tradable: false, closePath: false, pins, reasons: [...reasons, error instanceof Error ? error.message : 'Phoenix state could not be read.'] };
      }
    },
  };
}
