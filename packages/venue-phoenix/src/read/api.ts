import type { Exact } from '@opensquadron/contracts';
import { PHOENIX_API_URL } from '../pins.ts';
import { numberTextToExact } from './exact.ts';

/** A JSON number kept as its exact text. The reviver below replaces every number with one of these. */
export class ApiNumber {
  readonly exact: Exact;
  constructor(exact: Exact) { this.exact = exact; }
}
type Json = ApiNumber | string | boolean | null | Json[] | { [key: string]: Json };
type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

const reviver: Reviver = (_key, value, context) => {
  if (typeof value !== 'number') return value;
  if (context?.source === undefined) throw new Error('The runtime does not expose JSON number text');
  return new ApiNumber(numberTextToExact(context.source));
};
export function parseApiJson(text: string): Json {
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]) as Json;
}

function object(value: Json | undefined, what: string): { [key: string]: Json } {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value instanceof ApiNumber) throw new Error(`Phoenix API: ${what} is not an object`);
  return value;
}
function array(value: Json | undefined, what: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`Phoenix API: ${what} is not a list`);
  return value;
}
function text(o: { [key: string]: Json }, key: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new Error(`Phoenix API: ${key} is not a string`);
  return v;
}
function decimal(o: { [key: string]: Json }, key: string): Exact {
  const v = o[key];
  if (!(v instanceof ApiNumber)) throw new Error(`Phoenix API: ${key} is not a number`);
  return v.exact;
}
function integer(o: { [key: string]: Json }, key: string): bigint {
  const v = o[key];
  const source = v instanceof ApiNumber ? v.exact : typeof v === 'string' ? v : undefined;
  if (source === undefined || !/^-?(0|[1-9][0-9]*)$/.test(source)) throw new Error(`Phoenix API: ${key} is not an integer`);
  return BigInt(source);
}
function safeInteger(o: { [key: string]: Json }, key: string): number {
  const v = integer(o, key);
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Phoenix API: ${key} is out of range`);
  return Number(v);
}

function signedSmall(o: { [key: string]: Json }, key: string): number {
  const v = integer(o, key);
  if (v < -128n || v > 127n) throw new Error(`Phoenix API: ${key} is out of range`);
  return Number(v);
}

export interface PhoenixStats {
  symbol: string;
  /** USD. */
  markPrice: Exact;
  oraclePrice: Exact;
  /** Percent per year. Positive means longs pay shorts. */
  annualizedFundingPct: Exact;
  /** Percent per hour. */
  currentFundingPctPerHour: Exact;
  /** When the API computed the figures, in milliseconds since the Unix epoch. */
  timestampMs: number;
}
export interface PhoenixLeverageTier { maxLeverage: Exact; maxSizeBaseLots: bigint }
export interface PhoenixStatsSnapshot {
  slot: number;
  openInterestBaseLots: bigint;
  fundingStartIntervalTimestamp: number;
  cumulativeFundingRate: bigint;
}
export interface PhoenixMarketConfig {
  symbol: string;
  assetId: number;
  status: string;
  marketPubkey: string;
  tickSize: bigint;
  baseLotsDecimals: number;
  /** A fraction of notional, not a percentage. */
  takerFee: Exact;
  leverageTiers: PhoenixLeverageTier[];
  fundingIntervalSeconds: number;
  fundingPeriodSeconds: number;
  maxFundingRatePerInterval: bigint;
  openInterestCapBaseLots: bigint;
  isolatedOnly: boolean;
  snapshot: PhoenixStatsSnapshot | null;
}

/** Only the wanted symbols are read; the API lists many more markets and a change in one of them is not ours to reject. */
export function parseStats(json: Json, wanted: readonly string[]): Map<string, PhoenixStats> {
  const result = new Map<string, PhoenixStats>();
  for (const entry of array(object(json, 'stats response').markets, 'markets')) {
    const o = object(entry, 'market stats');
    if (!wanted.includes(text(o, 'symbol'))) continue;
    const stats: PhoenixStats = {
      symbol: text(o, 'symbol'), markPrice: decimal(o, 'mark_price'), oraclePrice: decimal(o, 'oracle_price'),
      annualizedFundingPct: decimal(o, 'annualized_funding_rate'), currentFundingPctPerHour: decimal(o, 'current_funding_rate'),
      timestampMs: safeInteger(o, 'timestamp_ms'),
    };
    result.set(stats.symbol, stats);
  }
  return result;
}
export function parseMarkets(json: Json, wanted: readonly string[]): Map<string, PhoenixMarketConfig> {
  const result = new Map<string, PhoenixMarketConfig>();
  for (const entry of array(json, 'market list')) {
    const o = object(entry, 'market');
    if (!wanted.includes(text(o, 'symbol'))) continue;
    const tiers = array(o.leverageTiers, 'leverageTiers').map((t): PhoenixLeverageTier => {
      const tier = object(t, 'leverage tier');
      return { maxLeverage: decimal(tier, 'maxLeverage'), maxSizeBaseLots: integer(tier, 'maxSizeBaseLots') };
    });
    const s = o.statsSnapshot;
    const snapshot = s === undefined || s === null ? null : (() => {
      const so = object(s, 'statsSnapshot');
      return { slot: safeInteger(so, 'slot'), openInterestBaseLots: integer(so, 'openInterestBaseLots'),
        fundingStartIntervalTimestamp: safeInteger(so, 'fundingStartIntervalTimestamp'), cumulativeFundingRate: integer(so, 'cumulativeFundingRate') };
    })();
    const isolated = o.isolatedOnly;
    if (typeof isolated !== 'boolean') throw new Error('Phoenix API: isolatedOnly is not a boolean');
    const config: PhoenixMarketConfig = {
      symbol: text(o, 'symbol'), assetId: safeInteger(o, 'assetId'), status: text(o, 'marketStatus'), marketPubkey: text(o, 'marketPubkey'),
      tickSize: integer(o, 'tickSize'), baseLotsDecimals: signedSmall(o, 'baseLotsDecimals'), takerFee: decimal(o, 'takerFee'),
      leverageTiers: tiers, fundingIntervalSeconds: safeInteger(o, 'fundingIntervalSeconds'),
      fundingPeriodSeconds: safeInteger(o, 'fundingPeriodSeconds'), maxFundingRatePerInterval: integer(o, 'maxFundingRatePerInterval'),
      openInterestCapBaseLots: integer(o, 'openInterestCapBaseLots'), isolatedOnly: isolated, snapshot,
    };
    result.set(config.symbol, config);
  }
  return result;
}

export type FetchFn = (url: string, init?: { signal?: AbortSignal; redirect?: 'error'; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
export interface PhoenixApi {
  readonly url: string;
  stats(symbols: readonly string[]): Promise<Map<string, PhoenixStats>>;
  markets(symbols: readonly string[]): Promise<Map<string, PhoenixMarketConfig>>;
}
/** The public Phoenix API. Both calls are free and need no key. */
export function createPhoenixApi(options: { fetch?: FetchFn; url?: string; timeoutMs?: number } = {}): PhoenixApi {
  const url = (options.url ?? PHOENIX_API_URL).replace(/\/+$/, '');
  const fetchFn: FetchFn = options.fetch ?? ((u, init) => fetch(u, init));
  const timeoutMs = options.timeoutMs ?? 10_000;
  async function get(path: string): Promise<Json> {
    const response = await fetchFn(`${url}${path}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`Phoenix API ${path} answered ${response.status}`);
    return parseApiJson(await response.text());
  }
  return {
    url,
    stats: async (symbols) => parseStats(await get('/v1/markets/stats/latest'), symbols),
    markets: async (symbols) => parseMarkets(await get('/v1/view/exchange/markets'), symbols),
  };
}
