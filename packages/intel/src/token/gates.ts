/**
 * Tier-gate parsers for G-M1 (CoinMarketCap) and G-M2 (CoinGecko).
 * Token checks call only endpoints that these gate files proved with HTTP 200.
 */
import type { CoinGeckoPlan } from "@opensquadron/market";

/** Paths G-M1 proved broken (HTTP 400/500); never enabled even if listed with status 200. */
export const EXCLUDED_CMC_TOKEN_PATHS: ReadonlySet<string> = new Set([
  "/v4/dex/pairs/ohlcv/latest",
  "/v1/dex/token-liquidity/query",
]);

export const CMC_SECURITY_DETAIL_PATH = "/v1/dex/security/detail";
export const CMC_HOLDERS_LIST_PATH = "/v1/dex/holders/list";
export const CMC_HOLDERS_COUNT_PATH = "/v1/dex/holders/count";

export const COINGECKO_ONCHAIN_TOKEN_INFO_PATH = "/onchain/networks/solana/tokens/{mint}/info";
export const COINGECKO_ONCHAIN_POOLS_PATH = "/onchain/networks/solana/tokens/{mint}/pools";
export const COINGECKO_ONCHAIN_POOL_DETAIL_PATH = "/onchain/networks/solana/pools/{pool}";

export interface CmcTokenGate {
  securityDetail: boolean;
  holdersList: boolean;
  holdersCount: boolean;
  expiresAt: number;
  rateLimitMinute?: number;
}

export interface CoinGeckoTokenGate {
  plan: CoinGeckoPlan;
  keyAccepted: boolean;
  onchainTokenInfo: boolean;
  pools: boolean;
  poolDetail: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseIsoTime(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) {
    throw new Error("Invalid gate timestamp");
  }
  const parsed = Date.parse(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid gate timestamp");
  return parsed;
}

/**
 * Read served token security and holder endpoints from `proof/gates/m1.json`.
 * Absent or null gate enables nothing; excluded endpoints are never enabled.
 */
export function parseCmcTokenGate(raw: unknown): CmcTokenGate {
  const empty: CmcTokenGate = {
    securityDetail: false,
    holdersList: false,
    holdersCount: false,
    expiresAt: Infinity,
  };
  if (raw === null || raw === undefined) return empty;
  if (!isRecord(raw) || raw.gate !== "G-M1") throw new Error("Expected G-M1 gate document");
  if (!Array.isArray(raw.endpoints)) throw new Error("Invalid G-M1 endpoints list");

  let rateLimitMinute: number | undefined;
  if (isRecord(raw.plan)) {
    const limit = raw.plan.rateLimitMinute;
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
      rateLimitMinute = limit;
    }
  }
  const expiresAt = raw.expiresAt != null ? parseIsoTime(raw.expiresAt) : Infinity;

  const allowed = new Set<string>();
  const seen = new Set<string>();
  for (const item of raw.endpoints) {
    if (!isRecord(item) || typeof item.path !== "string" || !item.path) {
      throw new Error("Invalid G-M1 endpoint entry");
    }
    const status = item.status;
    if (seen.has(item.path) || typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error("Invalid G-M1 endpoint status");
    }
    seen.add(item.path);
    const served = item.served === undefined ? status === 200 : item.served === true;
    if (status === 200 && served && !EXCLUDED_CMC_TOKEN_PATHS.has(item.path)) {
      allowed.add(item.path);
    }
  }

  return {
    securityDetail: allowed.has(CMC_SECURITY_DETAIL_PATH),
    holdersList: allowed.has(CMC_HOLDERS_LIST_PATH),
    holdersCount: allowed.has(CMC_HOLDERS_COUNT_PATH),
    expiresAt,
    ...(rateLimitMinute === undefined ? {} : { rateLimitMinute }),
  };
}

/**
 * Read served CoinGecko on-chain token endpoints from `proof/gates/m2.json` for a specific plan.
 * Absent or null gate, or a plan whose key was rejected, enables nothing.
 */
export function parseCoinGeckoTokenGate(raw: unknown, plan: CoinGeckoPlan): CoinGeckoTokenGate {
  const empty: CoinGeckoTokenGate = {
    plan,
    keyAccepted: false,
    onchainTokenInfo: false,
    pools: false,
    poolDetail: false,
  };
  if (raw === null || raw === undefined) return empty;
  if (!isRecord(raw) || raw.gate !== "G-M2") throw new Error("Expected G-M2 gate document");
  if (!Array.isArray(raw.endpoints)) throw new Error("Invalid G-M2 endpoints list");

  let keyAccepted = false;
  if (isRecord(raw.plans) && isRecord(raw.plans[plan])) {
    const planState = raw.plans[plan] as Record<string, unknown>;
    keyAccepted = planState.serves_key === true || planState.key_accepted === true;
  }
  if (!keyAccepted) return empty;

  const allowed = new Set<string>();
  const seen = new Set<string>();
  for (const item of raw.endpoints) {
    if (!isRecord(item) || typeof item.path !== "string" || !item.path) {
      throw new Error("Invalid G-M2 endpoint entry");
    }
    const status = item.status;
    if (seen.has(item.path) || typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error("Invalid G-M2 endpoint status");
    }
    seen.add(item.path);
    if (status === 200 && item.plan === plan) allowed.add(item.path);
  }

  return {
    plan,
    keyAccepted,
    onchainTokenInfo: allowed.has(COINGECKO_ONCHAIN_TOKEN_INFO_PATH),
    pools: allowed.has(COINGECKO_ONCHAIN_POOLS_PATH),
    poolDetail: allowed.has(COINGECKO_ONCHAIN_POOL_DETAIL_PATH),
  };
}
