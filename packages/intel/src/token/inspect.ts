/**
 * End-to-end token security and holder-concentration inspector.
 * Reads mint authority, freeze authority and Token-2022 extensions from chain through both RPC
 * endpoints (`rpc.readVerified`), then combines only provider endpoints proved by G-M1 and G-M2.
 */
import type { Address, DecodedAction, Finding, ReadOptions, Rpc, UnixMs } from "@opensquadron/contracts";
import type { CoinGeckoAdapter, OnchainTokenInfo, PoolDetail } from "@opensquadron/market";
import { cmpDec, parseDec } from "./decimal.ts";
import { checkToken } from "./checks.ts";
import type { TokenCheckInputs, TokenCheckOptions } from "./checks.ts";
import type { CmcHoldersSummary, CmcTokenClient, CmcTokenSecurity, ProviderOutcome } from "./cmc.ts";
import {
  COINGECKO_ONCHAIN_POOLS_PATH,
  COINGECKO_ONCHAIN_POOL_DETAIL_PATH,
  COINGECKO_ONCHAIN_TOKEN_INFO_PATH,
  parseCoinGeckoTokenGate,
} from "./gates.ts";
import { readOnchainMint } from "./mint.ts";
import type { OnchainMintRead } from "./mint.ts";

export type CoinGeckoTokenSource = Pick<CoinGeckoAdapter, "plan" | "onchainTokenInfo">
  & Partial<Pick<CoinGeckoAdapter, "pools" | "poolDetail">>;

export interface InspectTokenOptions extends Omit<TokenCheckOptions, "now"> {
  mint: Address;
  /** Product RPC client supporting two-endpoint byte-compared `readVerified`. */
  rpc: Pick<Rpc, "readVerified">;
  readOptions?: ReadOptions;
  /** CoinGecko adapter from `@opensquadron/market` (FIX-MKT paid-tier methods). */
  coingecko?: CoinGeckoTokenSource;
  /** Parsed `proof/gates/m2.json`. Required to enable any CoinGecko endpoint. */
  coingeckoGate?: unknown;
  /** Gate-driven CoinMarketCap token client (`createCmcTokenClient`). */
  cmc?: CmcTokenClient;
  /** When true (or when `pool` is supplied), read CoinGecko pool detail if G-M2 proved it. */
  includePoolDetail?: boolean;
  /** Explicit pool address for CoinGecko `poolDetail`; otherwise the deepest pool is picked. */
  pool?: Address;
  now?: () => UnixMs;
}

export interface TokenInspection {
  mint: Address;
  chain: OnchainMintRead;
  coingeckoInfo: ProviderOutcome<OnchainTokenInfo>;
  coingeckoPoolDetail?: ProviderOutcome<PoolDetail>;
  cmcSecurity: ProviderOutcome<CmcTokenSecurity>;
  cmcHolders: ProviderOutcome<CmcHoldersSummary>;
  cmcHoldersCount: ProviderOutcome<number>;
  findings: Finding[];
}

function classifyCoinGeckoError(error: unknown, endpoint: string): ProviderOutcome<never> {
  const message = error instanceof Error ? error.message : "";
  const match = /^CoinGecko HTTP (\d{3})$/.exec(message);
  if (match) {
    const code = Number(match[1]);
    if (code === 404) {
      return { status: "noData", reason: "tokenNotIndexed", endpoint };
    }
    return {
      status: "unavailable",
      reason: code === 429 ? "rateLimited" : `http_${code}`,
      endpoint,
      httpStatus: code,
    };
  }
  return { status: "unavailable", reason: "providerDown", endpoint };
}

async function readCoinGeckoInfo(
  mint: Address,
  coingecko: CoinGeckoTokenSource | undefined,
  coingeckoGate: unknown,
): Promise<ProviderOutcome<OnchainTokenInfo>> {
  if (!coingecko) {
    return { status: "disabled", reason: "providerNotConfigured", endpoint: COINGECKO_ONCHAIN_TOKEN_INFO_PATH };
  }
  const gate = parseCoinGeckoTokenGate(coingeckoGate, coingecko.plan);
  if (!gate.onchainTokenInfo) {
    return { status: "disabled", reason: "endpointNotServedByGate", endpoint: COINGECKO_ONCHAIN_TOKEN_INFO_PATH };
  }
  try {
    const reading = await coingecko.onchainTokenInfo(mint);
    return { status: "ok", reading };
  } catch (error) {
    return classifyCoinGeckoError(error, COINGECKO_ONCHAIN_TOKEN_INFO_PATH);
  }
}

async function readCoinGeckoPoolDetail(
  mint: Address,
  explicitPool: Address | undefined,
  coingecko: CoinGeckoTokenSource | undefined,
  coingeckoGate: unknown,
): Promise<ProviderOutcome<PoolDetail>> {
  if (!coingecko || !coingecko.poolDetail) {
    return { status: "disabled", reason: "providerNotConfigured", endpoint: COINGECKO_ONCHAIN_POOL_DETAIL_PATH };
  }
  const gate = parseCoinGeckoTokenGate(coingeckoGate, coingecko.plan);
  if (!gate.poolDetail) {
    return { status: "disabled", reason: "endpointNotServedByGate", endpoint: COINGECKO_ONCHAIN_POOL_DETAIL_PATH };
  }
  let targetPool = explicitPool;
  if (!targetPool) {
    if (!gate.pools || !coingecko.pools) {
      return { status: "disabled", reason: "endpointNotServedByGate", endpoint: COINGECKO_ONCHAIN_POOLS_PATH };
    }
    try {
      const pools = await coingecko.pools(mint);
      if (pools.length === 0) {
        return { status: "noData", reason: "noPoolFound", endpoint: COINGECKO_ONCHAIN_POOLS_PATH };
      }
      const deepest = pools.reduce((best, p) =>
        cmpDec(parseDec(p.reserveUsd), parseDec(best.reserveUsd)) > 0 ? p : best);
      targetPool = deepest.pool;
    } catch (error) {
      return classifyCoinGeckoError(error, COINGECKO_ONCHAIN_POOLS_PATH);
    }
  }
  try {
    const reading = await coingecko.poolDetail(targetPool);
    return { status: "ok", reading };
  } catch (error) {
    return classifyCoinGeckoError(error, COINGECKO_ONCHAIN_POOL_DETAIL_PATH);
  }
}

/**
 * Inspect one Solana token mint from chain (both RPC endpoints) and the gated CoinGecko and
 * CoinMarketCap endpoints, returning both the raw outcomes and the `token.security` + `token.holders` findings.
 */
export async function inspectToken(options: InspectTokenOptions): Promise<TokenInspection> {
  const now = options.now ?? Date.now;
  const wantPool = options.includePoolDetail === true || options.pool !== undefined;

  const [chain, coingeckoInfo, coingeckoPoolDetail, cmcSecurity, cmcHolders, cmcHoldersCount] = await Promise.all([
    readOnchainMint(options.rpc, options.mint, { readOptions: options.readOptions, now }),
    readCoinGeckoInfo(options.mint, options.coingecko, options.coingeckoGate),
    wantPool
      ? readCoinGeckoPoolDetail(options.mint, options.pool, options.coingecko, options.coingeckoGate)
      : Promise.resolve(undefined),
    options.cmc
      ? options.cmc.securityDetail(options.mint)
      : Promise.resolve<ProviderOutcome<CmcTokenSecurity>>({ status: "disabled", reason: "providerNotConfigured" }),
    options.cmc
      ? options.cmc.holdersList(options.mint)
      : Promise.resolve<ProviderOutcome<CmcHoldersSummary>>({ status: "disabled", reason: "providerNotConfigured" }),
    options.cmc
      ? options.cmc.holdersCount(options.mint)
      : Promise.resolve<ProviderOutcome<number>>({ status: "disabled", reason: "providerNotConfigured" }),
  ]);

  const checkInputs: TokenCheckInputs = {
    mint: options.mint,
    chain,
    coingeckoInfo,
    ...(coingeckoPoolDetail === undefined ? {} : { coingeckoPoolDetail }),
    cmcSecurity,
    cmcHolders,
    cmcHoldersCount,
  };
  const checkOptions: TokenCheckOptions = {
    now: now(),
    maxAgeMs: options.maxAgeMs,
    ...(options.maxTop10HolderPct === undefined ? {} : { maxTop10HolderPct: options.maxTop10HolderPct }),
    ...(options.maxTop1HolderPct === undefined ? {} : { maxTop1HolderPct: options.maxTop1HolderPct }),
    ...(options.maxDeveloperHoldingPct === undefined ? {} : { maxDeveloperHoldingPct: options.maxDeveloperHoldingPct }),
    ...(options.minHolderCount === undefined ? {} : { minHolderCount: options.minHolderCount }),
    ...(options.maxTaxPct === undefined ? {} : { maxTaxPct: options.maxTaxPct }),
    ...(options.minLockedLiquidityPct === undefined ? {} : { minLockedLiquidityPct: options.minLockedLiquidityPct }),
  };
  const findings = checkToken(checkInputs, checkOptions);

  return {
    mint: options.mint,
    chain,
    coingeckoInfo,
    ...(coingeckoPoolDetail === undefined ? {} : { coingeckoPoolDetail }),
    cmcSecurity,
    cmcHolders,
    cmcHoldersCount,
    findings,
  };
}

/** Extract unique SPL/Token-2022 mint addresses referenced by decoded proposal actions (skipping native SOL). */
export function extractTokenMints(actions: readonly DecodedAction[]): Address[] {
  const mints = new Set<Address>();
  const add = (mint: Address | "SOL") => {
    if (mint !== "SOL") mints.add(mint);
  };
  for (const action of actions) {
    if (action.kind === "transfer") add(action.asset.mint);
    else if (action.kind === "swap") {
      add(action.sell.mint);
      add(action.buy.mint);
    } else if (action.kind === "perp.open" || action.kind === "perp.close") {
      if (action.collateral) add(action.collateral.asset.mint);
    } else if (action.kind === "perp.collateral") {
      add(action.asset.mint);
    }
  }
  return [...mints];
}

/** Inspect every unique SPL/Token-2022 mint in a proposal's decoded actions, returning all findings in order. */
export async function inspectProposalTokens(
  actions: readonly DecodedAction[],
  options: Omit<InspectTokenOptions, "mint">,
): Promise<Finding[]> {
  const mints = extractTokenMints(actions);
  const findings: Finding[] = [];
  for (const mint of mints) {
    const result = await inspectToken({ ...options, mint });
    findings.push(...result.findings);
  }
  return findings;
}
