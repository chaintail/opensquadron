/**
 * Pure token security and holder-concentration checks producing the frozen `Finding` contract.
 * No network calls, clock reads, environment reads or keys: callers pass the verified on-chain
 * mint read and provider outcomes (or use `inspectToken` to gather them).
 */
import type { Address, Exact, Finding, FindingVerdict, Reading, RiskCode, UnixMs } from "@opensquadron/contracts";
import type { OnchainTokenInfo, PoolDetail } from "@opensquadron/market";
import { cmpDec, isZeroDec, maxDec, parseDec, parsePct, renderExact } from "./decimal.ts";
import type { Dec } from "./decimal.ts";
import type { CmcHoldersSummary, CmcTokenSecurity, ProviderOutcome } from "./cmc.ts";
import { hasDistinctHosts, sanitizeVerifiedRead } from "./mint.ts";
import type { OnchainMintRead } from "./mint.ts";

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Default holder-concentration thresholds. Equality with a threshold passes. */
export const DEFAULT_MAX_TOP10_HOLDER_PCT: Exact = "50";
export const DEFAULT_MAX_TOP1_HOLDER_PCT: Exact = "25";
export const DEFAULT_MAX_DEVELOPER_HOLDING_PCT: Exact = "10";
export const DEFAULT_MIN_HOLDER_COUNT = 100;
export const DEFAULT_MAX_TAX_PCT: Exact = "0";
/** Provider holder-distribution snapshots refresh on a slower cadence than live quotes (1 hour default). */
export const DEFAULT_HOLDERS_MAX_AGE_MS = 3_600_000;

const CRITICAL_CMC_RISK_CODES = new Set([
  "honeypot",
  "rug_pull",
  "fake_token",
  "hack",
  "malicious_creator",
]);

const CRITICAL_CMC_SECURITY_LEVELS = new Set([
  "danger",
  "high",
  "high_risk",
  "critical",
  "scam",
]);

const SAFE_CMC_SECURITY_LEVELS = new Set([
  "safe",
  "low",
  "low_risk",
]);

export interface TokenCheckOptions {
  now: UnixMs;
  maxAgeMs: number;
  /** Maximum age for CoinGecko's `holders.lastUpdated` snapshot timestamp. Default 3 600 000 ms (1 hour). */
  holdersMaxAgeMs?: number;
  /** Review when top-10 holders exceed this percentage of supply. Default `"50"`. */
  maxTop10HolderPct?: Exact;
  /** Review when the single largest holder exceeds this percentage of supply. Default `"25"`. */
  maxTop1HolderPct?: Exact;
  /** Review when reported developer holdings exceed this percentage of supply. Default `"10"`. */
  maxDeveloperHoldingPct?: Exact;
  /** Review when reported holder count is strictly below this integer. Default `100`. */
  minHolderCount?: number;
  /** Review when CMC buy or sell tax exceeds this percentage. Default `"0"`. */
  maxTaxPct?: Exact;
  /** Optional floor for CoinGecko `poolDetail.lockedLiquidityPct`; review when strictly below. */
  minLockedLiquidityPct?: Exact;
}

export interface TokenCheckInputs {
  mint: Address;
  /** Two-endpoint byte-compared on-chain mint read (`readOnchainMint`). */
  chain?: OnchainMintRead;
  /** CoinGecko paid-tier `/onchain/networks/solana/tokens/{mint}/info` outcome. */
  coingeckoInfo?: ProviderOutcome<OnchainTokenInfo>;
  /** Optional CoinGecko paid-tier `/onchain/networks/solana/pools/{pool}` outcome. */
  coingeckoPoolDetail?: ProviderOutcome<PoolDetail>;
  /** CoinMarketCap `/v1/dex/security/detail` outcome (only when G-M1 proved it). */
  cmcSecurity?: ProviderOutcome<CmcTokenSecurity>;
  /** CoinMarketCap `/v1/dex/holders/list` outcome (only when G-M1 proved it). */
  cmcHolders?: ProviderOutcome<CmcHoldersSummary>;
  /** CoinMarketCap `/v1/dex/holders/count` outcome (only when G-M1 proved it). */
  cmcHoldersCount?: ProviderOutcome<number>;
}

interface ResolvedOptions {
  now: UnixMs;
  maxAgeMs: number;
  holdersMaxAgeMs: number;
  maxTop10HolderPct: Dec;
  maxTop1HolderPct: Dec;
  maxDeveloperHoldingPct: Dec;
  minHolderCount: number;
  maxTaxPct: Dec;
  minLockedLiquidityPct?: Dec;
}

function validInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a nonnegative safe integer`);
  }
  return value;
}

function validMint(mint: Address): Address {
  if (typeof mint !== "string" || !MINT_RE.test(mint)) {
    throw new RangeError("mint must be a valid Solana base58 address");
  }
  return mint;
}

function resolveOptions(options: TokenCheckOptions): ResolvedOptions {
  const now = validInt(options.now, "now");
  const maxAgeMs = validInt(options.maxAgeMs, "maxAgeMs");
  const holdersMaxAgeMs = validInt(options.holdersMaxAgeMs ?? Math.max(maxAgeMs, DEFAULT_HOLDERS_MAX_AGE_MS), "holdersMaxAgeMs");
  const minHolderCount = validInt(options.minHolderCount ?? DEFAULT_MIN_HOLDER_COUNT, "minHolderCount");
  const maxTop10HolderPct = parsePct(options.maxTop10HolderPct ?? DEFAULT_MAX_TOP10_HOLDER_PCT, "maxTop10HolderPct");
  const maxTop1HolderPct = parsePct(options.maxTop1HolderPct ?? DEFAULT_MAX_TOP1_HOLDER_PCT, "maxTop1HolderPct");
  const maxDeveloperHoldingPct = parsePct(options.maxDeveloperHoldingPct ?? DEFAULT_MAX_DEVELOPER_HOLDING_PCT, "maxDeveloperHoldingPct");
  const maxTaxPct = parsePct(options.maxTaxPct ?? DEFAULT_MAX_TAX_PCT, "maxTaxPct");
  const minLockedLiquidityPct = options.minLockedLiquidityPct === undefined
    ? undefined
    : parsePct(options.minLockedLiquidityPct, "minLockedLiquidityPct");
  return {
    now,
    maxAgeMs,
    holdersMaxAgeMs,
    maxTop10HolderPct,
    maxTop1HolderPct,
    maxDeveloperHoldingPct,
    minHolderCount,
    maxTaxPct,
    ...(minLockedLiquidityPct === undefined ? {} : { minLockedLiquidityPct }),
  };
}

function plainReading(r: Reading<string>): Reading<string> {
  return {
    value: r.value,
    source: r.source,
    observedAt: r.observedAt,
    stale: r.stale,
    ...(r.sourceAt !== undefined ? { sourceAt: r.sourceAt } : {}),
    ...(r.slot !== undefined ? { slot: r.slot } : {}),
    ...(r.endpoint !== undefined ? { endpoint: r.endpoint } : {}),
  };
}

function readingStale(r: Pick<Reading<unknown>, "observedAt" | "sourceAt" | "stale">, now: UnixMs, maxAgeMs: number): boolean {
  validInt(r.observedAt, "observedAt");
  if (r.sourceAt !== undefined) validInt(r.sourceAt, "sourceAt");
  const earliest = r.sourceAt !== undefined ? Math.min(r.observedAt, r.sourceAt) : r.observedAt;
  return r.stale || r.observedAt > now || (r.sourceAt !== undefined && r.sourceAt > now) || now - earliest > maxAgeMs;
}

function makeFinding(
  check: string,
  verdict: FindingVerdict,
  title: string,
  inputs: Record<string, string>,
  sources: readonly Reading<string>[],
  code?: RiskCode,
): Finding {
  return {
    check,
    verdict,
    title,
    inputs,
    sources: sources.map(plainReading),
    ...(code === undefined ? {} : { code }),
  };
}

function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function securityTitle(
  endpointMismatch: boolean,
  stopReasons: readonly string[],
  reviewReasons: readonly string[],
  availabilityReasons: readonly string[],
): string {
  if (endpointMismatch) return "Two independent RPC endpoints disagreed on the mint account";
  if (stopReasons.includes("honeypot")) return "Token is flagged as a honeypot";
  if (stopReasons.includes("rugPull") || stopReasons.includes("fakeToken")) return "Token is flagged as high risk";
  if (stopReasons.length > 0) return "Critical token security risk detected";
  if (reviewReasons.includes("freezeAuthorityActive")) return "Token has an active freeze authority";
  if (reviewReasons.includes("token2022TransferHook") || reviewReasons.includes("token2022TransferFee")) {
    return "Token-2022 mint carries a transfer hook or transfer fee";
  }
  if (reviewReasons.includes("mintAuthorityActive")) return "Token has an active mint authority";
  if (reviewReasons.length > 0) return "Token security flags require review";
  if (availabilityReasons.length > 0) return "Token security data is unavailable or stale";
  return "No token security risks found";
}

/**
 * Evaluate token security from the verified two-endpoint on-chain mint read and the proved
 * CoinGecko and CoinMarketCap endpoints.
 *
 * Rules:
 * - RPC endpoint mismatch is an unacknowledgeable `stop` (`ENDPOINT_MISMATCH`).
 * - Confirmed honeypot, rug-pull, fake-token or red/critical CMC security hits are `stop` (`TOKEN_SECURITY`).
 * - Active freeze authority, active mint authority, Token-2022 transfer hook or transfer fee,
 *   permanent delegate, pausable/non-transferable/default-frozen extensions, transfer taxes, or
 *   provider authority disagreements are at least `review` (`TOKEN_SECURITY`).
 * - Any proved provider that is down, stale or has no data for the token gives `review` with the
 *   reason, never `pass`. Zero usable providers also gives `review`.
 */
export function checkTokenSecurity(input: TokenCheckInputs, options: TokenCheckOptions): Finding {
  const mint = validMint(input.mint);
  const o = resolveOptions(options);
  const inputs: Record<string, string> = { mint };
  const sources: Reading<string>[] = [];

  let endpointMismatch = false;
  const stopReasons: string[] = [];
  const reviewReasons: string[] = [];
  const availabilityReasons: string[] = [];
  let usableProviders = 0;

  let chainFreezeActive: boolean | undefined;
  let chainMintActive: boolean | undefined;

  // 1. On-chain two-endpoint verified mint read.
  const chain = input.chain;
  if (!chain) {
    pushUnique(availabilityReasons, "chain:missing");
    inputs.chainStatus = "missing";
  } else if (chain.status === "mismatch") {
    endpointMismatch = true;
    pushUnique(stopReasons, chain.reason);
    const safeRead = sanitizeVerifiedRead(chain.read);
    inputs.chainStatus = "mismatch";
    inputs.endpoints = JSON.stringify(safeRead.endpoints);
    inputs.match = String(safeRead.match);
    inputs.acknowledgeable = "false";
  } else if (chain.status === "ok") {
    const safeRead = sanitizeVerifiedRead(chain.read);
    const complete = chain.read.accounts.length > 0
      && chain.read.accounts.every((a) => a.address === mint && /^[0-9a-f]{64}$/.test(a.dataHash) && Number.isSafeInteger(a.slot) && a.slot >= 0);
    if (!chain.read.match || !hasDistinctHosts(chain.read.endpoints) || !complete) {
      endpointMismatch = true;
      pushUnique(stopReasons, !chain.read.match ? "endpointMismatch" : "endpointsNotIndependent");
      inputs.chainStatus = "mismatch";
      inputs.endpoints = JSON.stringify(safeRead.endpoints);
      inputs.match = String(safeRead.match);
      inputs.acknowledgeable = "false";
    } else {
      const m = chain.mint;
      if (m.mint !== mint) {
        pushUnique(availabilityReasons, "chain:mintAddressMismatch");
        inputs.chainStatus = "invalid";
      } else {
        const stale = readingStale({ observedAt: chain.observedAt, stale: false }, o.now, o.maxAgeMs);
        if (stale) pushUnique(availabilityReasons, "chain:stale");
        inputs.chainStatus = stale ? "stale" : "verified";
        inputs.tokenProgram = m.tokenProgram;
        inputs.tokenProgramKind = m.programKind;
        inputs.mintAuthority = m.mintAuthority ?? "none";
        inputs.freezeAuthority = m.freezeAuthority ?? "none";
        inputs.decimals = String(m.decimals);
        inputs.supply = m.supply;
        if (m.programKind === "token-2022") {
          inputs.extensions = JSON.stringify(m.extensions.names);
        }
        const summary = `${m.programKind} mint=${m.mintAuthority ? "active" : "none"} freeze=${m.freezeAuthority ? "active" : "none"}`;
        for (const ep of safeRead.endpoints) {
          sources.push({
            value: summary,
            source: "chain",
            observedAt: chain.observedAt,
            slot: m.slot,
            stale,
            endpoint: ep,
          });
        }

        chainFreezeActive = m.freezeAuthority !== null;
        chainMintActive = m.mintAuthority !== null;
        if (chainFreezeActive) pushUnique(reviewReasons, "freezeAuthorityActive");
        if (chainMintActive) pushUnique(reviewReasons, "mintAuthorityActive");

        // Token-2022 extensions: transfer hook and transfer fee always require review at least.
        if (m.extensions.transferHook !== undefined) {
          pushUnique(reviewReasons, "token2022TransferHook");
          inputs.transferHookProgram = m.extensions.transferHook.programId ?? "unset";
          inputs.transferHookAuthority = m.extensions.transferHook.authority ?? "none";
        }
        if (m.extensions.transferFeeConfig !== undefined) {
          pushUnique(reviewReasons, "token2022TransferFee");
          inputs.transferFeeOlderBps = String(m.extensions.transferFeeConfig.olderTransferFee.basisPoints);
          inputs.transferFeeNewerBps = String(m.extensions.transferFeeConfig.newerTransferFee.basisPoints);
          inputs.transferFeeConfigAuthority = m.extensions.transferFeeConfig.transferFeeConfigAuthority ?? "none";
        }
        if (m.extensions.permanentDelegate) {
          pushUnique(reviewReasons, "token2022PermanentDelegate");
          inputs.permanentDelegate = m.extensions.permanentDelegate;
        }
        if (m.extensions.defaultAccountState === "frozen") {
          pushUnique(reviewReasons, "token2022DefaultFrozen");
          inputs.defaultAccountState = "frozen";
        }
        if (m.extensions.nonTransferable) {
          pushUnique(reviewReasons, "token2022NonTransferable");
          inputs.nonTransferable = "true";
        }
        if (m.extensions.pausableConfig && (m.extensions.pausableConfig.authority !== null || m.extensions.pausableConfig.paused)) {
          pushUnique(reviewReasons, "token2022Pausable");
          inputs.pausableAuthority = m.extensions.pausableConfig.authority ?? "none";
          inputs.paused = String(m.extensions.pausableConfig.paused);
        }
        if (m.extensions.mintCloseAuthority) {
          pushUnique(reviewReasons, "token2022MintCloseAuthority");
          inputs.mintCloseAuthority = m.extensions.mintCloseAuthority;
        }
        if (m.extensions.permissionedBurnAuthority) {
          pushUnique(reviewReasons, "token2022PermissionedBurn");
          inputs.permissionedBurnAuthority = m.extensions.permissionedBurnAuthority;
        }
      }
    }
  } else {
    pushUnique(availabilityReasons, `chain:${chain.reason}`);
    inputs.chainStatus = chain.reason;
  }

  // 2. CoinGecko on-chain token info.
  const cg = input.coingeckoInfo;
  if (!cg || cg.status === "disabled") {
    inputs.coingeckoStatus = cg?.reason ?? "notProvided";
  } else if (cg.status === "noData" || cg.status === "unavailable") {
    pushUnique(availabilityReasons, `coingecko:${cg.reason}`);
    inputs.coingeckoStatus = cg.reason;
    if (cg.status === "noData" && cg.reading) sources.push(cg.reading);
  } else {
    usableProviders++;
    const r = cg.reading;
    const info = r.value;
    const stale = readingStale(r, o.now, o.maxAgeMs);
    if (stale) pushUnique(availabilityReasons, "coingecko:stale");
    if (info.address !== mint) pushUnique(availabilityReasons, "coingecko:mintMismatch");
    inputs.coingeckoStatus = stale ? "stale" : "ok";
    inputs.coingeckoMintAuthority = info.mintAuthority ?? "unknown";
    inputs.coingeckoFreezeAuthority = info.freezeAuthority ?? "unknown";
    inputs.coingeckoHoneypot = info.isHoneypot ?? "unknown";
    if (info.gtScore !== undefined) inputs.coingeckoGtScore = info.gtScore;
    if (info.gtVerified !== undefined) inputs.coingeckoGtVerified = String(info.gtVerified);
    sources.push({
      value: `${info.symbol} mint=${info.mintAuthority ?? "unknown"} freeze=${info.freezeAuthority ?? "unknown"} honeypot=${info.isHoneypot ?? "unknown"}`,
      source: "coingecko",
      observedAt: r.observedAt,
      ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
      ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
      stale,
    });

    if (info.isHoneypot === "yes") pushUnique(stopReasons, "honeypot");
    if (info.freezeAuthority === "yes") pushUnique(reviewReasons, "freezeAuthorityActive");
    if (info.mintAuthority === "yes") pushUnique(reviewReasons, "mintAuthorityActive");

    if (chainFreezeActive !== undefined) {
      if ((chainFreezeActive && info.freezeAuthority === "no") || (!chainFreezeActive && info.freezeAuthority === "yes")) {
        pushUnique(reviewReasons, "authorityDisagreement:coingeckoFreeze");
      }
    }
    if (chainMintActive !== undefined) {
      if ((chainMintActive && info.mintAuthority === "no") || (!chainMintActive && info.mintAuthority === "yes")) {
        pushUnique(reviewReasons, "authorityDisagreement:coingeckoMint");
      }
    }
  }

  // 3. CoinMarketCap /v1/dex/security/detail.
  const cmc = input.cmcSecurity;
  if (!cmc || cmc.status === "disabled") {
    inputs.cmcSecurityStatus = cmc?.reason ?? "notProvided";
  } else if (cmc.status === "noData" || cmc.status === "unavailable") {
    pushUnique(availabilityReasons, `cmc:${cmc.reason}`);
    inputs.cmcSecurityStatus = cmc.reason;
    if (cmc.status === "noData" && cmc.reading) sources.push(cmc.reading);
  } else {
    usableProviders++;
    const r = cmc.reading;
    const sec = r.value;
    const stale = readingStale(r, o.now, o.maxAgeMs);
    if (stale) pushUnique(availabilityReasons, "cmc:stale");
    if (sec.mint !== mint) pushUnique(availabilityReasons, "cmc:mintMismatch");
    inputs.cmcSecurityStatus = stale ? "stale" : "ok";
    inputs.cmcSecurityLevel = sec.securityLevel ?? "unknown";
    if (sec.categoryLevel !== null) inputs.cmcCategoryLevel = sec.categoryLevel;
    inputs.cmcMintable = sec.solanaDisplay.mintable;
    inputs.cmcFreezable = sec.solanaDisplay.freezable;
    if (sec.buyTaxPct !== undefined) inputs.cmcBuyTaxPct = sec.buyTaxPct;
    if (sec.sellTaxPct !== undefined) inputs.cmcSellTaxPct = sec.sellTaxPct;
    if (sec.hits.length > 0) {
      inputs.cmcSecurityHits = JSON.stringify(sec.hits.map((h) => h.riskCode ?? h.code));
    }
    sources.push({
      value: `level=${sec.securityLevel ?? "unknown"} hits=${sec.hits.length}`,
      source: "cmc",
      observedAt: r.observedAt,
      ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
      ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
      stale,
    });

    if (sec.solanaDisplay.rugPull === "yes") pushUnique(stopReasons, "rugPull");
    if (sec.solanaDisplay.fakeToken === "yes") pushUnique(stopReasons, "fakeToken");
    if (sec.securityLevel !== null && CRITICAL_CMC_SECURITY_LEVELS.has(sec.securityLevel)) {
      pushUnique(stopReasons, "cmcSecurityDanger");
    } else if (sec.securityLevel !== null && !SAFE_CMC_SECURITY_LEVELS.has(sec.securityLevel)) {
      pushUnique(reviewReasons, `cmcSecurityLevel:${sec.securityLevel}`);
    }

    if (sec.solanaDisplay.freezable === "yes") pushUnique(reviewReasons, "freezeAuthorityActive");
    if (sec.solanaDisplay.mintable === "yes") pushUnique(reviewReasons, "mintAuthorityActive");

    for (const hit of sec.hits) {
      const code = hit.riskCode;
      if (hit.riskyLevel === "r" || (code !== undefined && CRITICAL_CMC_RISK_CODES.has(code))) {
        pushUnique(stopReasons, `cmcCriticalRisk:${code ?? hit.code}`);
      } else if (code === "mintable") {
        pushUnique(reviewReasons, "mintAuthorityActive");
      } else if (code === "freezable" || /freez/i.test(hit.code)) {
        pushUnique(reviewReasons, "freezeAuthorityActive");
      } else {
        pushUnique(reviewReasons, `cmcRiskItem:${code ?? hit.code}`);
      }
    }

    if (sec.buyTaxPct !== undefined && cmpDec(parseDec(sec.buyTaxPct, "buyTaxPct"), o.maxTaxPct) > 0) {
      pushUnique(reviewReasons, "transferTax:buy");
    }
    if (sec.sellTaxPct !== undefined && cmpDec(parseDec(sec.sellTaxPct, "sellTaxPct"), o.maxTaxPct) > 0) {
      pushUnique(reviewReasons, "transferTax:sell");
    }

    if (chainFreezeActive !== undefined) {
      if ((chainFreezeActive && sec.solanaDisplay.freezable === "no") || (!chainFreezeActive && sec.solanaDisplay.freezable === "yes")) {
        pushUnique(reviewReasons, "authorityDisagreement:cmcFreeze");
      }
    }
    if (chainMintActive !== undefined) {
      if ((chainMintActive && sec.solanaDisplay.mintable === "no") || (!chainMintActive && sec.solanaDisplay.mintable === "yes")) {
        pushUnique(reviewReasons, "authorityDisagreement:cmcMint");
      }
    }
  }

  // 4. Optional CoinGecko pool detail (locked liquidity and pool metadata).
  const poolDetail = input.coingeckoPoolDetail;
  if (poolDetail && poolDetail.status !== "disabled") {
    if (poolDetail.status === "noData" || poolDetail.status === "unavailable") {
      pushUnique(availabilityReasons, `poolDetail:${poolDetail.reason}`);
      inputs.poolDetailStatus = poolDetail.reason;
      if (poolDetail.status === "noData" && poolDetail.reading) sources.push(poolDetail.reading);
    } else {
      const r = poolDetail.reading;
      const detail = r.value;
      const stale = readingStale(r, o.now, o.maxAgeMs);
      if (stale) pushUnique(availabilityReasons, "poolDetail:stale");
      inputs.poolDetailStatus = stale ? "stale" : "ok";
      inputs.pool = detail.pool;
      inputs.poolDex = detail.dex;
      inputs.poolReserveUsd = detail.reserveUsd;
      if (detail.lockedLiquidityPct !== undefined) {
        inputs.poolLockedLiquidityPct = detail.lockedLiquidityPct;
        if (
          o.minLockedLiquidityPct !== undefined
          && cmpDec(parseDec(detail.lockedLiquidityPct, "lockedLiquidityPct"), o.minLockedLiquidityPct) < 0
        ) {
          pushUnique(reviewReasons, "lowLockedLiquidity");
        }
      }
      if (detail.feePct !== undefined) inputs.poolFeePct = detail.feePct;
      sources.push({
        value: `${detail.dex} pool ${detail.pool} reserve=${detail.reserveUsd}`,
        source: "coingecko",
        observedAt: r.observedAt,
        ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
        ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
        stale,
      });
    }
  }

  if (usableProviders === 0) {
    pushUnique(availabilityReasons, "noProvedProvider");
  }

  const allReasons = [...stopReasons, ...reviewReasons, ...availabilityReasons];
  if (allReasons.length > 0) inputs.reasons = JSON.stringify(allReasons);
  if (stopReasons.length > 0) inputs.reason = stopReasons[0]!;
  else if (reviewReasons.length > 0) inputs.reason = reviewReasons[0]!;
  else if (availabilityReasons.length > 0) inputs.reason = availabilityReasons[0]!;

  const title = securityTitle(endpointMismatch, stopReasons, reviewReasons, availabilityReasons);
  if (endpointMismatch) {
    return makeFinding("token.security", "stop", title, inputs, sources, "ENDPOINT_MISMATCH");
  }
  if (stopReasons.length > 0) {
    return makeFinding("token.security", "stop", title, inputs, sources, "TOKEN_SECURITY");
  }
  if (reviewReasons.length > 0) {
    return makeFinding("token.security", "review", title, inputs, sources, "TOKEN_SECURITY");
  }
  if (availabilityReasons.length > 0) {
    return makeFinding("token.security", "review", title, inputs, sources, "DATA_STALE");
  }
  return makeFinding("token.security", "pass", title, inputs, sources);
}

/**
 * Evaluate holder concentration from proved CoinGecko (`onchainTokenInfo.holders`) and
 * CoinMarketCap (`/v1/dex/holders/list`, `/v1/dex/holders/count`) endpoints.
 *
 * Rules:
 * - Takes the highest (most conservative) top-10 percentage and lowest holder count across
 *   available providers, comparing with exact decimal arithmetic.
 * - Exceeding `maxTop10HolderPct`, `maxTop1HolderPct`, `maxDeveloperHoldingPct`, or falling
 *   below `minHolderCount` gives `review` (`TOKEN_SECURITY`).
 * - Any proved provider that is down, stale or missing holder distribution gives `review`
 *   with the reason, never `pass`.
 */
export function checkTokenHolders(input: TokenCheckInputs, options: TokenCheckOptions): Finding {
  const mint = validMint(input.mint);
  const o = resolveOptions(options);
  const inputs: Record<string, string> = {
    mint,
    maxTop10HolderPct: renderExact(o.maxTop10HolderPct),
    maxTop1HolderPct: renderExact(o.maxTop1HolderPct),
    maxDeveloperHoldingPct: renderExact(o.maxDeveloperHoldingPct),
    minHolderCount: String(o.minHolderCount),
  };
  const sources: Reading<string>[] = [];

  const reviewReasons: string[] = [];
  const availabilityReasons: string[] = [];

  let worstTop10: Dec | undefined;
  let worstTop1: Dec | undefined;
  let worstDev: Dec | undefined;
  let lowestCount: number | undefined;

  const recordTop10 = (value: Exact) => {
    const parsed = parseDec(value, "top10Pct");
    worstTop10 = worstTop10 === undefined ? parsed : maxDec(worstTop10, parsed);
  };
  const recordCount = (count: number) => {
    validInt(count, "holderCount");
    lowestCount = lowestCount === undefined ? count : Math.min(lowestCount, count);
  };

  // 1. CoinGecko onchainTokenInfo holders.
  const cg = input.coingeckoInfo;
  if (!cg || cg.status === "disabled") {
    inputs.coingeckoHoldersStatus = cg?.reason ?? "notProvided";
  } else if (cg.status === "noData" || cg.status === "unavailable") {
    pushUnique(availabilityReasons, `coingecko:${cg.reason}`);
    inputs.coingeckoHoldersStatus = cg.reason;
    if (cg.status === "noData" && cg.reading) sources.push(cg.reading);
  } else {
    const r = cg.reading;
    const info = r.value;
    const stale = readingStale(r, o.now, o.maxAgeMs);
    if (stale) pushUnique(availabilityReasons, "coingecko:stale");
    if (info.address !== mint) pushUnique(availabilityReasons, "coingecko:mintMismatch");

    let holdersStale = false;
    if (info.holders?.lastUpdated !== undefined) {
      validInt(info.holders.lastUpdated, "holders.lastUpdated");
      if (info.holders.lastUpdated > o.now || o.now - info.holders.lastUpdated > o.holdersMaxAgeMs) {
        holdersStale = true;
        pushUnique(availabilityReasons, "coingecko:holdersStale");
      }
    }

    if (!info.holders || info.holders.top10Pct === undefined) {
      pushUnique(availabilityReasons, "coingecko:missingHolderDistribution");
      inputs.coingeckoHoldersStatus = "missingHolderDistribution";
      sources.push({
        value: "no holder distribution reported",
        source: "coingecko",
        observedAt: r.observedAt,
        ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
        ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
        stale: stale || holdersStale,
      });
    } else {
      inputs.coingeckoHoldersStatus = stale || holdersStale ? "stale" : "ok";
      inputs.coingeckoTop10Pct = info.holders.top10Pct;
      inputs.coingeckoHolderCount = String(info.holders.count);
      recordTop10(info.holders.top10Pct);
      recordCount(info.holders.count);
      sources.push({
        value: `top10=${info.holders.top10Pct}% count=${info.holders.count}`,
        source: "coingecko",
        observedAt: r.observedAt,
        ...(info.holders.lastUpdated !== undefined
          ? { sourceAt: info.holders.lastUpdated }
          : r.sourceAt !== undefined ? { sourceAt: r.sourceAt } : {}),
        ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
        stale: stale || holdersStale,
      });
    }

    if (info.developerHoldingPct !== undefined) {
      const dev = parseDec(info.developerHoldingPct, "developerHoldingPct");
      inputs.developerHoldingPct = renderExact(dev);
      if (!isZeroDec(dev)) {
        worstDev = worstDev === undefined ? dev : maxDec(worstDev, dev);
      }
    }
  }

  // 2. CoinMarketCap /v1/dex/holders/list.
  const cmcList = input.cmcHolders;
  if (!cmcList || cmcList.status === "disabled") {
    inputs.cmcHoldersStatus = cmcList?.reason ?? "notProvided";
  } else if (cmcList.status === "noData" || cmcList.status === "unavailable") {
    pushUnique(availabilityReasons, `cmcHolders:${cmcList.reason}`);
    inputs.cmcHoldersStatus = cmcList.reason;
    if (cmcList.status === "noData" && cmcList.reading) sources.push(cmcList.reading);
  } else {
    const r = cmcList.reading;
    const summary = r.value;
    const stale = readingStale(r, o.now, o.maxAgeMs);
    if (stale) pushUnique(availabilityReasons, "cmcHolders:stale");
    if (summary.mint !== mint) pushUnique(availabilityReasons, "cmcHolders:mintMismatch");
    inputs.cmcHoldersStatus = stale ? "stale" : "ok";
    inputs.cmcTop10Pct = summary.top10Pct;
    inputs.cmcTop1Pct = summary.top1Pct;
    inputs.cmcHoldersReturned = String(summary.returnedCount);
    recordTop10(summary.top10Pct);
    const top1 = parseDec(summary.top1Pct, "top1Pct");
    worstTop1 = worstTop1 === undefined ? top1 : maxDec(worstTop1, top1);
    sources.push({
      value: `top10=${summary.top10Pct}% top1=${summary.top1Pct}% (${summary.returnedCount} holders)`,
      source: "cmc",
      observedAt: r.observedAt,
      ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
      ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
      stale,
    });
  }

  // 3. CoinMarketCap /v1/dex/holders/count.
  const cmcCount = input.cmcHoldersCount;
  if (!cmcCount || cmcCount.status === "disabled") {
    inputs.cmcHoldersCountStatus = cmcCount?.reason ?? "notProvided";
  } else if (cmcCount.status === "noData" || cmcCount.status === "unavailable") {
    pushUnique(availabilityReasons, `cmcHoldersCount:${cmcCount.reason}`);
    inputs.cmcHoldersCountStatus = cmcCount.reason;
    if (cmcCount.status === "noData" && cmcCount.reading) sources.push(cmcCount.reading);
  } else {
    const r = cmcCount.reading;
    const stale = readingStale(r, o.now, o.maxAgeMs);
    if (stale) pushUnique(availabilityReasons, "cmcHoldersCount:stale");
    inputs.cmcHoldersCountStatus = stale ? "stale" : "ok";
    inputs.cmcHolderCount = String(r.value);
    recordCount(r.value);
    sources.push({
      value: `holders=${r.value}`,
      source: "cmc",
      observedAt: r.observedAt,
      ...(r.sourceAt === undefined ? {} : { sourceAt: r.sourceAt }),
      ...(r.endpoint === undefined ? {} : { endpoint: r.endpoint }),
      stale,
    });
  }

  // 4. Evaluate concentration thresholds.
  if (worstTop10 === undefined) {
    pushUnique(availabilityReasons, "missingTop10HolderPct");
  } else {
    inputs.top10HolderPct = renderExact(worstTop10);
    if (cmpDec(worstTop10, o.maxTop10HolderPct) > 0) {
      pushUnique(reviewReasons, "top10ConcentrationHigh");
    }
  }
  if (worstTop1 !== undefined) {
    inputs.top1HolderPct = renderExact(worstTop1);
    if (cmpDec(worstTop1, o.maxTop1HolderPct) > 0) {
      pushUnique(reviewReasons, "top1ConcentrationHigh");
    }
  }
  if (worstDev !== undefined && cmpDec(worstDev, o.maxDeveloperHoldingPct) > 0) {
    pushUnique(reviewReasons, "developerHoldingHigh");
  }
  if (lowestCount !== undefined) {
    inputs.holderCount = String(lowestCount);
    if (lowestCount < o.minHolderCount) {
      pushUnique(reviewReasons, "holderCountLow");
    }
  }

  const allReasons = [...reviewReasons, ...availabilityReasons];
  if (allReasons.length > 0) inputs.reasons = JSON.stringify(allReasons);
  if (reviewReasons.length > 0) {
    inputs.reason = reviewReasons[0]!;
    return makeFinding("token.holders", "review", "Token holder concentration requires review", inputs, sources, "TOKEN_SECURITY");
  }
  if (availabilityReasons.length > 0) {
    inputs.reason = availabilityReasons[0]!;
    return makeFinding("token.holders", "review", "Token holder data is unavailable or stale", inputs, sources, "DATA_STALE");
  }
  return makeFinding("token.holders", "pass", "Token holder distribution is within thresholds", inputs, sources);
}

/** Run both token security and holder-concentration checks for one mint. */
export function checkToken(input: TokenCheckInputs, options: TokenCheckOptions): Finding[] {
  return [
    checkTokenSecurity(input, options),
    checkTokenHolders(input, options),
  ];
}
