import type {
  AccountInfo,
  Address,
  BuildEnv,
  Ctx,
  Exact,
  HedgeRequest,
  InnerPlan,
  Ix,
  PerpMarket,
  PerpMarketSide,
  PerpPosition,
  PerpQuote,
  PerpsVenue,
  PerpSymbol,
  Reading,
  Settlement,
  SimulationResult,
  Sig,
  U64,
  VenueCapabilities,
  VenueStatus,
  VerifiedRead,
} from '@opensquadron/contracts';
import {
  BuildEnvSchema,
  HedgeRequestSchema,
  PerpPositionSchema,
  PerpQuoteSchema,
  TOKEN_PROGRAM_ID,
} from '@opensquadron/contracts';
import { compare, divide, multiply, negate, quantize, toRaw } from '@opensquadron/risk';
import { associatedTokenAddress } from '@opensquadron/solana';
import {
  PHOENIX_ASSET_IDS,
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_MARKETS,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import { scaled, ticksToUsd } from '../read/exact.ts';
import {
  buildPositionsFromChain,
  checkReturnToken,
  decodeArenaHeader,
  decodeGlobalConfiguration,
  decodeOrderbookHeader,
  decodePerpAssetMapFull,
  decodeSplTokenAccount,
  decodeTrader,
  divCeil,
  positionInitialMarginQuoteLots,
  readWithdrawQueue,
  requireFlatTrader,
  solvePhoenixLiquidationTicks,
} from './accounts.ts';
import type { ChainPerpAssetMapFull, ChainPerpMarketRisk, DecodedGlobalConfiguration, DecodedTrader } from './accounts.ts';
import { decode, explainError } from './decode.ts';
import { decodeBase64Strict } from './bytes.ts';
import { kitToIx } from './kit.ts';
import { createPhoenixOnboarding } from './onboarding.ts';
import type { PhoenixOnboardingOptions } from './onboarding.ts';
import {
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_VAULT,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_GTI_HEADER,
  PHOENIX_MARKET_PINS,
  PHOENIX_ORDER_FLAGS,
  PHOENIX_ORDER_SIDE,
  PHOENIX_SELF_TRADE,
  PHOENIX_WITHDRAW_QUEUE,
  REQUIRED_TRADER_CAPABILITY_MASK,
  TRADER_CAPABILITY,
  buildCreateAssociatedTokenAccountKitIx,
  buildDepositFundsKitIx,
  buildEmberDepositKitIx,
  buildEmberWithdrawKitIx,
  buildPlaceMarketOrderKitIx,
  buildSplTokenApproveKitIx,
  buildWithdrawFundsKitIx,
  phoenixTraderAddress,
} from './wire.ts';

const SYMBOLS: readonly PerpSymbol[] = ['SOL', 'BTC', 'ETH'];
const CHAIN_MAX_AGE_SLOTS = 300n;
const QUOTE_TTL_MS = 60_000;
const EXECUTE_CU_LIMIT = 400_000;
const MAX_VERIFIED_READ_ATTEMPTS = 4;
const BPS = 10_000n;
const SECONDS_PER_YEAR = '31536000';

const PHOENIX_CAPABILITIES_DATA: VenueCapabilities = {
  maturity: 'production',
  settle: 'sync',
  symbols: ['SOL', 'BTC', 'ETH'],
  needsOnboarding: true,
  carryModel: 'funding',
};

export const PHOENIX_CAPABILITIES: Readonly<VenueCapabilities> = Object.freeze(PHOENIX_CAPABILITIES_DATA);

export class PhoenixWriteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PhoenixWriteError';
    this.code = code;
  }
}

function assertPositiveU64(raw: bigint, label: string): bigint {
  if (raw <= 0n || raw > 0xffff_ffff_ffff_ffffn) throw new RangeError(`${label} must be positive`);
  return raw;
}

function usdToQuoteLots(amountUsd: Exact, rounding: 'floor' | 'ceil' | 'towardZero' = 'towardZero'): bigint {
  return assertPositiveU64(BigInt(toRaw(amountUsd, 6, rounding)), 'USDC amount');
}

function checkSlippageBps(value: number): bigint {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) throw new RangeError('Slippage bps must be in 0..10000');
  return BigInt(value);
}

function checkBuildEnv(e: BuildEnv): void {
  BuildEnvSchema.parse(e);
}

function isMinContextSlotError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (typeof current !== 'object') break;
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (record.code === -32016) return true;
    if (
      typeof record.message === 'string'
      && (
        record.message.includes('-32016')
        || record.message.includes('minContextSlot')
        || record.message.includes('Minimum context slot')
      )
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function highestReadSlot(read: VerifiedRead): number | undefined {
  let max: number | undefined;
  for (const entry of read.accounts) {
    if (Number.isSafeInteger(entry.slot) && entry.slot >= 0) {
      max = max === undefined ? entry.slot : Math.max(max, entry.slot);
    }
  }
  return max;
}

/**
 * Reads accounts from two independent RPC endpoints via `readVerified` with bounded slot-pinned
 * retries when fast-changing global Phoenix accounts transiently skew across slots.
 * Never weakens two-endpoint byte-for-byte agreement: if endpoints still disagree after bounded
 * attempts, throws `PhoenixWriteError('endpointMismatch', ...)`.
 */
async function verifiedAccounts(c: Ctx, addresses: readonly Address[]): Promise<(AccountInfo | null)[]> {
  let minContextSlot: number | undefined;
  let sawMismatch = false;

  for (let attempt = 1; attempt <= MAX_VERIFIED_READ_ATTEMPTS; attempt++) {
    let response: { accounts: (AccountInfo | null)[]; read: VerifiedRead };
    try {
      response = minContextSlot === undefined
        ? await c.rpc.readVerified([...addresses])
        : await c.rpc.readVerified([...addresses], { minContextSlot });
    } catch (error) {
      if (isMinContextSlotError(error)) {
        if (attempt < MAX_VERIFIED_READ_ATTEMPTS) continue;
        if (sawMismatch) {
          throw new PhoenixWriteError('endpointMismatch', 'Independent RPC endpoints disagreed on Phoenix chain accounts');
        }
      }
      throw error;
    }

    const { accounts, read } = response;
    if (read.match) {
      if (accounts.length !== addresses.length) throw new PhoenixWriteError('incompleteRead', 'Incomplete verified account response');
      for (let i = 0; i < addresses.length; i++) {
        const a = accounts[i];
        if (a && a.address !== addresses[i]) throw new PhoenixWriteError('accountOrderMismatch', 'Verified account address mismatch');
      }
      return accounts;
    }

    sawMismatch = true;
    const observedSlot = highestReadSlot(read);
    if (observedSlot !== undefined) {
      minContextSlot = minContextSlot === undefined || observedSlot > minContextSlot
        ? observedSlot
        : minContextSlot + 1;
    }
  }

  throw new PhoenixWriteError('endpointMismatch', 'Independent RPC endpoints disagreed on Phoenix chain accounts');
}

interface VerifiedExchangeContext {
  readonly globalConfig: DecodedGlobalConfiguration;
  readonly globalTraderIndex: readonly Address[];
  readonly activeTraderBuffer: readonly Address[];
}

function assertGlobalPins(gc: DecodedGlobalConfiguration): void {
  if (gc.accountKey !== PHOENIX_GLOBAL_CONFIG) throw new PhoenixWriteError('pinMismatch', 'GlobalConfiguration accountKey mismatch');
  if (gc.canonicalTokenMintKey !== PHOENIX_CANONICAL_MINT) throw new PhoenixWriteError('pinMismatch', 'Canonical mint differs from pin');
  if (gc.globalVaultKey !== PHOENIX_GLOBAL_VAULT) throw new PhoenixWriteError('pinMismatch', 'Global vault differs from pin');
  if (gc.perpAssetMapKey !== PHOENIX_PERP_ASSET_MAP) throw new PhoenixWriteError('pinMismatch', 'PerpAssetMap differs from pin');
  if (gc.withdrawQueueKey !== PHOENIX_WITHDRAW_QUEUE) throw new PhoenixWriteError('pinMismatch', 'WithdrawQueue differs from pin');
  if (gc.globalTraderIndexHeaderKey !== PHOENIX_GTI_HEADER) throw new PhoenixWriteError('pinMismatch', 'GTI header differs from pin');
  if (gc.activeTraderBufferHeaderKey !== PHOENIX_ATB_HEADER) throw new PhoenixWriteError('pinMismatch', 'ATB header differs from pin');
  if (!gc.exchangeActive) throw new PhoenixWriteError('exchangeInactive', 'Phoenix exchange is not active');
}

function assertMarketPins(symbol: PerpSymbol, market: ChainPerpMarketRisk | undefined): ChainPerpMarketRisk {
  if (!market) throw new PhoenixWriteError('missingMarket', `Phoenix PerpAssetMap has no ${symbol} market`);
  const pin = PHOENIX_MARKET_PINS[symbol];
  if (
    market.marketAccount !== pin.market
    || market.assetId !== pin.assetId
    || market.tickSize !== pin.tickSize
    || market.baseLotDecimals !== pin.baseLotDecimals
  ) {
    throw new PhoenixWriteError('pinMismatch', `${symbol} market terms differ from pins`);
  }
  if (market.markTicks <= 0n) throw new PhoenixWriteError('staleMark', `${symbol} chain mark price is zero`);
  return market;
}

function orderbookFor(symbol: PerpSymbol, account: AccountInfo | null | undefined) {
  if (!account) throw new PhoenixWriteError('missingOrderbook', `${symbol} orderbook is missing`);
  const ob = decodeOrderbookHeader(account);
  const pin = PHOENIX_MARKET_PINS[symbol];
  if (ob.address !== pin.market || ob.symbol !== symbol || ob.assetId !== pin.assetId ||
      ob.tickSize !== pin.tickSize || ob.baseLotsDecimals !== pin.baseLotDecimals) {
    throw new PhoenixWriteError('pinMismatch', `${symbol} orderbook header disagrees with the pinned market`);
  }
  return ob;
}

function tradingMarket(symbol: PerpSymbol, map: ChainPerpAssetMapFull, account: AccountInfo | null | undefined) {
  const market = assertMarketPins(symbol, map.bySymbol.get(symbol));
  const book = orderbookFor(symbol, account);
  if (book.marketStatus !== 1) throw new PhoenixWriteError('marketInactive', `${symbol} market is not active`);
  const age = BigInt(map.slot) - market.markSlot;
  if (age < 0n || age > CHAIN_MAX_AGE_SLOTS) throw new PhoenixWriteError('staleMark', `${symbol} chain mark price is stale`);
  return { market, book };
}

function verifyTraderAccount(account: AccountInfo | null, vault: Address, requiredCapabilities: number): DecodedTrader {
  if (!account) throw new PhoenixWriteError('notOnboarded', 'Vault Phoenix trader account does not exist on chain');
  const trader = decodeTrader(account);
  const expectedPda = phoenixTraderAddress(vault, 0, 0);
  if (trader.address !== expectedPda || trader.key !== expectedPda || trader.authority !== vault ||
      trader.positionAuthority !== vault || trader.traderPdaIndex !== 0 || trader.traderSubaccountIndex !== 0) {
    throw new PhoenixWriteError('traderIdentityMismatch', 'Phoenix trader account does not belong to this vault');
  }
  if ((trader.capabilityFlags & requiredCapabilities) !== requiredCapabilities) {
    throw new PhoenixWriteError('capabilityDenied', 'Phoenix trader account lacks required capabilities');
  }
  return trader;
}

function verifyUsdcFundingAccount(account: AccountInfo | null, vault: Address, minAmount: bigint): void {
  if (!account) throw new PhoenixWriteError('missingUsdcAta', 'Vault USDC token account does not exist');
  const token = decodeSplTokenAccount(account);
  if (!token.initialized || token.mint !== PHOENIX_USDC_MINT || token.owner !== vault) {
    throw new PhoenixWriteError('invalidUsdcAta', 'Vault USDC token account failed validation');
  }
  if (token.amount < minAmount) throw new PhoenixWriteError('insufficientUsdc', 'Vault USDC balance is below the required deposit');
}

/**
 * Reads global Phoenix exchange state and caller-requested accounts in a single atomic two-endpoint
 * `readVerified` snapshot so fast-changing exchange accounts and vault state agree at one context slot.
 */
async function readVerifiedExchangeWith(
  c: Ctx,
  extraAddresses: readonly Address[],
): Promise<{ readonly exchange: VerifiedExchangeContext; readonly extras: (AccountInfo | null)[] }> {
  const accounts = await verifiedAccounts(c, [
    PHOENIX_GLOBAL_CONFIG,
    PHOENIX_GTI_HEADER,
    PHOENIX_ATB_HEADER,
    ...extraAddresses,
  ]);
  return { exchange: exchangeFrom(accounts), extras: accounts.slice(3) };
}

function exchangeFrom([gcAcc, gtiAcc, atbAcc]: (AccountInfo | null)[]): VerifiedExchangeContext {
  if (!gcAcc || !gtiAcc || !atbAcc) throw new PhoenixWriteError('missingExchangeState', 'Phoenix exchange accounts are missing');
  const globalConfig = decodeGlobalConfiguration(gcAcc);
  assertGlobalPins(globalConfig);
  const gti = decodeArenaHeader(gtiAcc, 'gti');
  const atb = decodeArenaHeader(atbAcc, 'atb');
  return { globalConfig, globalTraderIndex: gti.addresses, activeTraderBuffer: atb.addresses };
}

function finalizePlan(instructions: Ix[], e: BuildEnv, extra?: Pick<InnerPlan, 'priceBand' | 'memo'>): InnerPlan {
  const actions = instructions.map((ix) => {
    const action = decode(ix);
    if (!action) throw new PhoenixWriteError('decodeMismatch', 'Built Phoenix instruction failed self-decode');
    return action;
  });
  return {
    vaultIndex: e.vaultIndex,
    instructions,
    lookupTables: [],
    ephemeralSigners: 0,
    actions,
    ...(extra ?? {}),
  };
}

/** Converts an exact base-unit decimal string to exact integer base lots, rejecting sub-lot dust. */
function exactBaseLots(sizeBase: Exact, baseLotDecimals: number): bigint {
  const floored = BigInt(toRaw(sizeBase, baseLotDecimals, 'floor'));
  const ceiled = BigInt(toRaw(sizeBase, baseLotDecimals, 'ceil'));
  if (floored !== ceiled || floored <= 0n) {
    throw new PhoenixWriteError('unalignedBaseLots', 'Order base size must be a positive whole number of Phoenix base lots');
  }
  return floored;
}

/** Converts an exact USD price string to exact integer ticks, rejecting off-tick prices. */
function exactPriceTicks(priceUsd: Exact, tickSize: bigint, baseLotDecimals: number): bigint {
  // priceUsd = ticks * tickSize * 10^(baseLotDecimals - 6) => ticks = priceUsd * 10^(6 - baseLotDecimals) / tickSize
  const scale = 6 - baseLotDecimals;
  const scaledValue = scale >= 0 ? multiply(priceUsd, (10n ** BigInt(scale)).toString()) : divide(priceUsd, (10n ** BigInt(-scale)).toString(), { places: 18, rounding: 'towardZero' });
  const floored = BigInt(toRaw(divide(scaledValue, tickSize.toString(), { places: 0, rounding: 'floor' }), 0, 'floor'));
  const ceiled = BigInt(toRaw(divide(scaledValue, tickSize.toString(), { places: 0, rounding: 'ceil' }), 0, 'ceil'));
  if (floored !== ceiled || floored <= 0n) {
    throw new PhoenixWriteError('unalignedTicks', 'Order limit price must align with Phoenix market ticks');
  }
  return floored;
}

export interface PhoenixIdleBalance {
  readonly owner: Address;
  readonly account: Address;
  readonly slot: number;
  readonly observedAt: number;
  /** Non-negative raw USDC units at six decimals. Locked margin is part of equity. */
  readonly amount: U64;
  /** Signed equity in USD. This is not a promise of withdrawable funds. */
  readonly valueUsd: Exact;
}

interface PhoenixPositionRead {
  positions: PerpPosition[];
  observedAt: number;
  sourceAt?: number;
}

// Associate idle equity with the exact read returned through the venue registry. A second
// query could race a fill and either omit the account or count the same margin twice.
const idleByRead = new WeakMap<PhoenixPositionRead, PhoenixIdleBalance>();

export function phoenixIdleBalance(read: PhoenixPositionRead, vault: Address): PhoenixIdleBalance | null {
  const balance = idleByRead.get(read);
  if (!balance) return null;
  if (read.positions.length || balance.owner !== vault || balance.observedAt !== read.observedAt) {
    throw new PhoenixWriteError('traderIdentityMismatch', 'Phoenix idle balance differs from the vault read');
  }
  return balance;
}

function positionKeys(vault: Address): Address[] {
  return [phoenixTraderAddress(vault, 0, 0), PHOENIX_PERP_ASSET_MAP, ...SYMBOLS.map(s => PHOENIX_MARKETS[s])];
}

function positionTrader(vault: Address, traderAcc: AccountInfo | undefined) {
  if (!traderAcc || traderAcc.executable || !Number.isSafeInteger(traderAcc.slot) || traderAcc.slot < 0) {
    throw new PhoenixWriteError('incompleteRead', 'Invalid Phoenix trader account evidence');
  }
  const trader = decodeTrader(traderAcc);
  const expected = phoenixTraderAddress(vault, 0, 0);
  if (trader.address !== expected || trader.key !== expected || trader.authority !== vault ||
      trader.traderPdaIndex !== 0 || trader.traderSubaccountIndex !== 0) {
    throw new PhoenixWriteError('traderIdentityMismatch', 'Phoenix trader account authority does not match vault');
  }
  return trader;
}

function positionRead(c: Ctx, vault: Address, accounts: (AccountInfo | null)[], verified: boolean): PhoenixPositionRead {
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  const read: PhoenixPositionRead = { positions: [], observedAt: c.now };
  if (accounts[0] === null) return read;
  const trader = positionTrader(vault, accounts[0]);
  if (trader.positions.every(p => p.baseLotPosition === 0n)) {
    if (verified && trader.quoteLotCollateral !== 0n) {
      idleByRead.set(read, Object.freeze({
        account: trader.address, owner: vault, observedAt: c.now, slot: trader.slot,
        amount: trader.quoteLotCollateral > 0n ? trader.quoteLotCollateral.toString() : '0',
        valueUsd: scaled(trader.quoteLotCollateral, 6),
      }));
    }
    return read;
  }
  const assetMapAcc = accounts[1] ?? null;
  if (!assetMapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const assetMap = decodePerpAssetMapFull(assetMapAcc);

  const takerFeeMicroBySymbol = new Map<string, number>();
  for (let i = 0; i < SYMBOLS.length; i++) {
    const symbol = SYMBOLS[i]!;
    const obAcc = accounts[2 + i];
    if (verified) {
      if (!trader.positions.some(p => p.assetId === PHOENIX_ASSET_IDS[symbol] && p.baseLotPosition !== 0n)) continue;
      const { market, book } = tradingMarket(symbol, assetMap, obAcc);
      if (assetMap.byAssetId.get(market.assetId) !== market) {
        throw new PhoenixWriteError('pinMismatch', 'Phoenix position and asset map disagree');
      }
      takerFeeMicroBySymbol.set(symbol, book.defaultTakerFeeMicro);
      continue;
    }
    if (!obAcc) continue;
    try {
      const header = orderbookFor(symbol, obAcc);
      takerFeeMicroBySymbol.set(symbol, header.defaultTakerFeeMicro);
    } catch {
      // Optional close-fee refinement; positions still decode cleanly from PerpAssetMap + Trader alone.
    }
  }

  read.positions = buildPositionsFromChain(trader, assetMap, takerFeeMicroBySymbol).map(p => PerpPositionSchema.parse(p));
  return read;
}

/** Plain read for position visibility. Only the paired version below can supply idle equity. */
export async function positions(c: Ctx, vault: Address): Promise<PerpPosition[]> {
  return positionRead(c, vault, await c.rpc.getAccounts(positionKeys(vault)), false).positions;
}

async function verifiedSnapshot(c: Ctx, keys: Address[], minContextSlot = 0) {
  const { accounts, read } = await c.rpc.readVerified(keys, { minContextSlot });
  if (!read.match || new URL(read.endpoints[0]).hostname === new URL(read.endpoints[1]).hostname) {
    throw new PhoenixWriteError('endpointMismatch', 'Independent RPC endpoints disagreed on Phoenix chain accounts');
  }
  if (accounts.length !== keys.length || read.accounts.length !== keys.length ||
      keys.some((key, i) => accounts[i] !== null && accounts[i]?.address !== key)) {
    throw new PhoenixWriteError('incompleteRead', 'Incomplete verified Phoenix position read');
  }
  const slot = read.accounts[0]!.slot;
  if (!Number.isSafeInteger(slot) || slot < minContextSlot) {
    throw new PhoenixWriteError('incompleteRead', 'Phoenix position snapshot is behind the trader read');
  }
  // Verify absence as well as presence. All contributing accounts must come from one bank.
  await Promise.all(keys.map(async (key, i) => {
    const account = accounts[i];
    const data = account ? decodeBase64Strict(account.dataB64) : new Uint8Array();
    if (!data) throw new PhoenixWriteError('incompleteRead', 'Invalid Phoenix position account bytes');
    const tagged = new Uint8Array(data.length + 1);
    tagged[0] = account ? 1 : 0;
    tagged.set(data, 1);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', tagged)), x => x.toString(16).padStart(2, '0')).join('');
    const evidence = read.accounts[i]!;
    if (evidence.address !== key || evidence.slot !== slot || evidence.dataHash !== hash || (account && account.slot !== slot)) {
      throw new PhoenixWriteError('incompleteRead', 'Phoenix account differs from the verified receipt');
    }
  }));
  return { accounts, endpoints: read.endpoints, slot };
}

/** Idle accounts never depend on the exchange's fast-changing books. If there are open legs,
 * use only the final, atomic read of the same trader plus its contributing markets. */
export async function positionsWithEvidence(c: Ctx, vault: Address): Promise<PhoenixPositionRead> {
  const key = phoenixTraderAddress(vault, 0, 0);
  const first = await verifiedSnapshot(c, [key]);
  const initial = first.accounts[0];
  if (initial === null) return positionRead(c, vault, first.accounts, true);
  const trader = positionTrader(vault, initial);
  const legs = trader.positions.filter(p => p.baseLotPosition !== 0n);
  if (!legs.length) return positionRead(c, vault, first.accounts, true);
  const symbols = SYMBOLS.filter(symbol => legs.some(p => p.assetId === PHOENIX_ASSET_IDS[symbol]));
  if (symbols.length !== legs.length) {
    throw new PhoenixWriteError('unsupportedMarket', 'Unsupported or duplicate Phoenix position market');
  }
  const keys = [key, PHOENIX_PERP_ASSET_MAP, ...symbols.map(symbol => PHOENIX_MARKETS[symbol])];
  const final = await verifiedSnapshot(c, keys, first.slot);
  const current = final.accounts[0];
  if (!current || current.owner !== initial!.owner || current.dataB64 !== initial!.dataB64 ||
      final.endpoints.some((endpoint, i) => endpoint !== first.endpoints[i])) {
    throw new PhoenixWriteError('traderChanged', 'Phoenix trader or verification endpoints changed. Refresh positions');
  }
  const books = SYMBOLS.map(symbol => final.accounts[keys.indexOf(PHOENIX_MARKETS[symbol])] ?? null);
  return positionRead(c, vault, [current, final.accounts[1] ?? null, ...books], true);
}

function chainCarryAprPct(market: ChainPerpMarketRisk): Exact {
  if (market.markTicks <= 0n || market.fundingIntervalSeconds <= 0n) return '0';
  // Chain-only conservative carry bound when no HTTP funding-rate history is fetched.
  return '0';
}

/** Chain-only market reader (decodes PerpAssetMap + OrderbookHeader accounts without Phoenix's HTTP API). */
export async function marketsFromChain(c: Ctx): Promise<PerpMarket[]> {
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  const addresses = [PHOENIX_PERP_ASSET_MAP, ...SYMBOLS.map((s) => PHOENIX_MARKETS[s])];
  const accounts = await c.rpc.getAccounts(addresses);
  const mapAcc = accounts[0];
  if (!mapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const map = decodePerpAssetMapFull(mapAcc);

  return SYMBOLS.flatMap((symbol, idx): PerpMarket[] => {
    const m = assertMarketPins(symbol, map.bySymbol.get(symbol));
    // No reliable fee without a verified header. Keep the other markets and the separate
    // positions read visible. An inactive but otherwise valid book still has a readable mark.
    let ob;
    try { ob = orderbookFor(symbol, accounts[1 + idx]); }
    catch { return []; }
    const age = BigInt(map.slot) - m.markSlot;
    const stale = age < 0n || age > CHAIN_MAX_AGE_SLOTS;
    const takerFeeMicro = ob.defaultTakerFeeMicro;
    // Fee in whole basis points, rounded up (3.5 bps -> 4 bps).
    const feeBps = Number(divCeil(BigInt(takerFeeMicro), 100n));
    const headroom = m.openInterestCapBaseLots > m.openInterestBaseLots
      ? m.openInterestCapBaseLots - m.openInterestBaseLots
      : 0n;
    const tier0 = m.leverageTiers[0];
    const maxLots = tier0 && tier0.upperBoundSize < headroom ? tier0.upperBoundSize : headroom;
    const maxSizeUsd = multiply(scaled(maxLots, m.baseLotDecimals), m.markPrice);
    const maxLeverage = m.leverageTiers.reduce<bigint>((best, t) => (t.maxLeverage > best ? t.maxLeverage : best), 0n).toString();
    const marketActive = ob.marketStatus === 1 && !stale;
    const mark: Reading<Exact> = {
      value: m.markPrice,
      source: 'chain',
      observedAt: c.now,
      slot: map.slot,
      stale,
      endpoint: c.rpc.endpoint,
    };
    const carryValue = chainCarryAprPct(m);
    const carry: Reading<Exact> = {
      value: carryValue,
      source: 'chain',
      observedAt: c.now,
      slot: map.slot,
      stale,
      endpoint: c.rpc.endpoint,
    };
    const collateral = { mint: PHOENIX_USDC_MINT, decimals: 6 };
    const side = (s: 'long' | 'short'): PerpMarketSide => ({
      side: s,
      collateral,
      feeBps,
      carryAprPct: s === 'short' ? carry : { ...carry, value: negate(carryValue) },
      maxSizeUsd,
      maxSizeBasis: 'remaining',
      minCollateral: { state: 'unknown' },
      active: marketActive,
    });
    return [{
      venue: 'phoenix',
      symbol,
      mark,
      feeBps,
      carryAprPct: carry,
      maxSizeUsd,
      minCollateralUsd: '0',
      minCollateral: { state: 'unknown' },
      maxLeverage,
      active: marketActive,
      sides: [side('long'), side('short')],
    }];
  });
}

/** Chain-only quote builder for Phoenix market orders. */
export async function quote(c: Ctx, request: HedgeRequest): Promise<PerpQuote> {
  const r = HedgeRequestSchema.parse(request);
  if (!Number.isSafeInteger(c.now) || c.now < 0) throw new Error('Invalid observation time');
  const [mapAcc, obAcc] = await c.rpc.getAccounts([PHOENIX_PERP_ASSET_MAP, PHOENIX_MARKETS[r.symbol]]);
  if (!mapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const map = decodePerpAssetMapFull(mapAcc);
  const { market, book } = tradingMarket(r.symbol, map, obAcc);
  return quoteAt(c.now, r, market, book.defaultTakerFeeMicro);
}

function quoteAt(observedAt: number, r: HedgeRequest, m: ChainPerpMarketRisk, takerFeeMicro: number): PerpQuote {
  const slip = checkSlippageBps(r.maxSlippageBps);
  const requestedNotionalQuoteLots = usdToQuoteLots(r.notionalUsd, 'towardZero');
  const collateralQuoteLots = usdToQuoteLots(r.collateralUsd, 'towardZero');
  const quoteLotsPerBaseLot = m.markTicks * m.tickSize;
  const baseLots = requestedNotionalQuoteLots / quoteLotsPerBaseLot;
  if (baseLots <= 0n) throw new PhoenixWriteError('belowMinLot', 'Requested notional is below one Phoenix base lot');

  const headroom = m.openInterestCapBaseLots > m.openInterestBaseLots
    ? m.openInterestCapBaseLots - m.openInterestBaseLots
    : 0n;
  if (baseLots > headroom) throw new PhoenixWriteError('exceedsCapacity', 'Requested size exceeds open interest headroom');

  const actualNotionalQuoteLots = baseLots * quoteLotsPerBaseLot;
  const feeQuoteLots = divCeil(actualNotionalQuoteLots * BigInt(takerFeeMicro), 1_000_000n);
  const initialMargin = positionInitialMarginQuoteLots(baseLots, m.markTicks, m);
  if (collateralQuoteLots <= feeQuoteLots || collateralQuoteLots - feeQuoteLots < initialMargin) {
    throw new PhoenixWriteError('insufficientMargin', 'Collateral is below initial margin requirement after taker fees');
  }

  // Round limit ticks inward inside the declared slippage band.
  const limitTicks = r.side === 'long'
    ? (m.markTicks * (BPS + slip)) / BPS
    : divCeil(m.markTicks * (BPS - slip), BPS);
  if (limitTicks <= 0n) throw new PhoenixWriteError('invalidPriceBand', 'Slippage produces a non-positive limit price');

  const signedLots = r.side === 'long' ? baseLots : -baseLots;
  const virtualQuote = -signedLots * quoteLotsPerBaseLot;
  const liqTicks = solvePhoenixLiquidationTicks({
    baseLotPosition: signedLots,
    virtualQuoteLotPosition: virtualQuote,
    collateralQuoteLots: collateralQuoteLots - feeQuoteLots,
    unsettledFundingQuoteLots: 0n,
    otherDiscountedUpnlQuoteLots: 0n,
    otherMaintenanceMarginQuoteLots: 0n,
    market: m,
  });

  const warnings = [
    'Phoenix market orders execute synchronously as IOC inside vault_transaction_execute.',
    'Liquidation price is computed from on-chain PerpAssetMap risk parameters before funding accrual.',
  ];
  if (m.fundingIntervalSeconds > 0n && m.maxFundingRate > 0n) {
    const capPerYear = quantize(
      multiply(
        multiply(divide(m.maxFundingRate.toString(), m.markTicks.toString(), { places: 12, rounding: 'ceil' }), '100'),
        divide(SECONDS_PER_YEAR, m.fundingIntervalSeconds.toString(), { places: 6, rounding: 'ceil' }),
      ),
      { places: 2, rounding: 'ceil' },
    );
    warnings.push(`Chain funding rate is capped at ${capPerYear}% APR.`);
  }

  return PerpQuoteSchema.parse({
    venue: 'phoenix',
    request: r,
    sizeBase: scaled(baseLots, m.baseLotDecimals),
    expectedPrice: m.markPrice,
    limitPrice: ticksToUsd(limitTicks, m.tickSize, m.baseLotDecimals),
    feeUsd: scaled(feeQuoteLots, 6),
    carryAprPct: chainCarryAprPct(m),
    liquidationPrice: liqTicks === null ? '0' : ticksToUsd(liqTicks, m.tickSize, m.baseLotDecimals),
    warnings,
    observedAt,
  });
}

/** Chain-only venue health and onboarding status check. */
export async function status(c: Ctx, vault?: Address): Promise<VenueStatus> {
  const pins: Record<string, Address> = {
    eternal: PHOENIX_ETERNAL_PROGRAM_ID,
    ember: PHOENIX_EMBER_PROGRAM_ID,
    emberState: PHOENIX_EMBER_STATE,
    emberVault: PHOENIX_EMBER_VAULT,
    globalConfig: PHOENIX_GLOBAL_CONFIG,
    globalVault: PHOENIX_GLOBAL_VAULT,
    canonicalMint: PHOENIX_CANONICAL_MINT,
    withdrawQueue: PHOENIX_WITHDRAW_QUEUE,
    perpAssetMap: PHOENIX_PERP_ASSET_MAP,
    ...PHOENIX_MARKETS,
  };
  const reasons: string[] = [];
  let onboarded: boolean | undefined;
  let ok = true;
  let closePath = true;

  try {
    const traderPda = vault ? phoenixTraderAddress(vault, 0, 0) : null;
    const addresses: Address[] = [
      PHOENIX_GLOBAL_CONFIG,
      PHOENIX_PERP_ASSET_MAP,
      PHOENIX_EMBER_STATE,
      PHOENIX_EMBER_VAULT,
      PHOENIX_GTI_HEADER,
      PHOENIX_ATB_HEADER,
      ...SYMBOLS.map((s) => PHOENIX_MARKETS[s]),
      ...(traderPda ? [traderPda] : []),
    ];
    const accounts = await c.rpc.getAccounts(addresses);
    const [gcAcc, mapAcc, emberStateAcc, emberVaultAcc, gtiAcc, atbAcc] = accounts;
    if (!gcAcc || !mapAcc || !emberStateAcc || !emberVaultAcc || !gtiAcc || !atbAcc) {
      throw new PhoenixWriteError('missingExchangeState', 'Required Phoenix chain accounts are missing');
    }
    const gc = decodeGlobalConfiguration(gcAcc);
    assertGlobalPins(gc);
    if (emberStateAcc.owner !== PHOENIX_EMBER_PROGRAM_ID) throw new PhoenixWriteError('pinMismatch', 'Ember state owner mismatch');
    const emberVault = decodeSplTokenAccount(emberVaultAcc);
    if (!emberVault.initialized || emberVault.mint !== PHOENIX_USDC_MINT || emberVault.owner !== PHOENIX_EMBER_STATE) {
      throw new PhoenixWriteError('pinMismatch', 'Ember vault token account failed verification');
    }
    decodeArenaHeader(gtiAcc, 'gti');
    decodeArenaHeader(atbAcc, 'atb');

    const map = decodePerpAssetMapFull(mapAcc);
    for (let i = 0; i < SYMBOLS.length; i++) {
      const symbol = SYMBOLS[i]!;
      tradingMarket(symbol, map, accounts[6 + i]);
    }

    if (vault && traderPda) {
      const traderAcc = accounts[9];
      if (traderAcc === undefined) throw new PhoenixWriteError('incompleteRead', 'Incomplete Phoenix account read');
      if (!traderAcc) {
        onboarded = false;
        reasons.push('Vault Phoenix trader account is not onboarded');
      } else {
        const trader = verifyTraderAccount(traderAcc, vault, 0);
        const ready = (trader.capabilityFlags & REQUIRED_TRADER_CAPABILITY_MASK) === REQUIRED_TRADER_CAPABILITY_MASK;
        onboarded = ready;
        if (!ready) reasons.push('Vault Phoenix trader account lacks required trading capabilities');
      }
    }
  } catch (error) {
    ok = false;
    closePath = false;
    if (vault) onboarded = false;
    reasons.push(error instanceof Error ? error.message : 'Phoenix chain state could not be verified');
  }

  const tradable = ok && closePath && (onboarded === undefined || onboarded === true);
  return {
    ok,
    tradable,
    closePath,
    ...(onboarded !== undefined ? { onboarded } : {}),
    reasons,
    pins,
  };
}

/** Builds a standalone Phoenix deposit plan: create Phoenix-token ATA (idempotent) + EmberDeposit + DepositFunds. */
export async function buildDeposit(c: Ctx, amountUsd: Exact, e: BuildEnv): Promise<InnerPlan> {
  checkBuildEnv(e);
  const amount = usdToQuoteLots(amountUsd, 'towardZero');
  const traderPda = phoenixTraderAddress(e.vault, 0, 0);
  const usdcAta = associatedTokenAddress(e.vault, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(e.vault, PHOENIX_CANONICAL_MINT);

  const { exchange, extras: [traderAcc, usdcAtaAcc] } = await readVerifiedExchangeWith(c, [traderPda, usdcAta]);
  verifyTraderAccount(traderAcc ?? null, e.vault, TRADER_CAPABILITY.CAN_DEPOSIT);
  verifyUsdcFundingAccount(usdcAtaAcc ?? null, e.vault, amount);

  const instructions: Ix[] = [
    kitToIx(buildCreateAssociatedTokenAccountKitIx({
      payer: e.vault,
      owner: e.vault,
      mint: PHOENIX_CANONICAL_MINT,
      ata: phoenixAta,
    })),
    kitToIx(buildEmberDepositKitIx({
      owner: e.vault,
      amount,
      usdcTokenAccount: usdcAta,
      phoenixTokenAccount: phoenixAta,
    })),
    kitToIx(buildDepositFundsKitIx({
      trader: e.vault,
      traderAccount: traderPda,
      traderTokenAccount: phoenixAta,
      amount,
      globalTraderIndex: exchange.globalTraderIndex,
      activeTraderBuffer: exchange.activeTraderBuffer,
    })),
  ];

  return finalizePlan(instructions, e);
}

/** Builds a standalone Phoenix PlaceMarketOrder plan (regular or reduce-only). */
export async function buildMarketOrder(
  c: Ctx,
  params: {
    symbol: PerpSymbol;
    side: 'long' | 'short';
    reduceOnly: boolean;
    sizeBase: Exact;
    limitPrice: Exact;
    referencePrice: Exact;
    bandBps: number;
    clientOrderId?: bigint;
  },
  e: BuildEnv,
): Promise<InnerPlan> {
  checkBuildEnv(e);
  checkSlippageBps(params.bandBps);
  const pin = PHOENIX_MARKET_PINS[params.symbol];
  const traderPda = phoenixTraderAddress(e.vault, 0, 0);
  const requiredCaps = params.reduceOnly
    ? TRADER_CAPABILITY.CAN_PLACE_MARKET
    : (TRADER_CAPABILITY.CAN_PLACE_MARKET | TRADER_CAPABILITY.CAN_RISK_INCREASE);

  const { exchange, extras: [traderAcc, mapAcc, bookAcc] } = await readVerifiedExchangeWith(c, [traderPda, PHOENIX_PERP_ASSET_MAP, pin.market]);
  verifyTraderAccount(traderAcc ?? null, e.vault, requiredCaps);
  if (!mapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const map = decodePerpAssetMapFull(mapAcc);
  const { market } = tradingMarket(params.symbol, map, bookAcc);

  const numBaseLots = exactBaseLots(params.sizeBase, market.baseLotDecimals);
  const limitTicks = exactPriceTicks(params.limitPrice, market.tickSize, market.baseLotDecimals);
  // Opening long = Bid, opening short = Ask; closing short (reduceOnly) = Bid, closing long (reduceOnly) = Ask.
  const orderSide = params.reduceOnly
    ? (params.side === 'short' ? PHOENIX_ORDER_SIDE.Bid : PHOENIX_ORDER_SIDE.Ask)
    : (params.side === 'long' ? PHOENIX_ORDER_SIDE.Bid : PHOENIX_ORDER_SIDE.Ask);

  const ix = kitToIx(buildPlaceMarketOrderKitIx({
    trader: e.vault,
    traderAccount: traderPda,
    orderbook: pin.market,
    splineCollection: pin.spline,
    globalTraderIndex: exchange.globalTraderIndex,
    activeTraderBuffer: exchange.activeTraderBuffer,
    orderPacket: {
      side: orderSide,
      priceInTicks: limitTicks,
      numBaseLots,
      numQuoteLots: null,
      minBaseLotsToFill: numBaseLots,
      minQuoteLotsToFill: 1n,
      selfTradeBehavior: PHOENIX_SELF_TRADE.Abort,
      matchLimit: null,
      clientOrderId: params.clientOrderId ?? BigInt(e.transactionIndex),
      lastValidSlot: null,
      orderFlags: params.reduceOnly ? PHOENIX_ORDER_FLAGS.ReduceOnly : PHOENIX_ORDER_FLAGS.None,
      cancelExisting: false,
    },
  }));

  return finalizePlan([ix], e, {
    priceBand: {
      limitPrice: ticksToUsd(limitTicks, market.tickSize, market.baseLotDecimals),
      referencePrice: params.referencePrice,
      bandBps: params.bandBps,
    },
  });
}

/**
 * Builds a Phoenix open plan from a frozen `PerpQuote`.
 * If the trader account already holds at least `q.request.collateralUsd`, emits only `PlaceMarketOrder`;
 * otherwise prepends `[createPhoenixAta, EmberDeposit, DepositFunds]` for the collateral shortfall.
 */
export const buildOpen: PerpsVenue['buildOpen'] = async (c, q, e) => {
  PerpQuoteSchema.parse(q);
  checkBuildEnv(e);
  if (q.venue !== 'phoenix') throw new PhoenixWriteError('wrongVenue', 'Quote does not belong to Phoenix');
  if (!Number.isSafeInteger(c.now) || q.observedAt > c.now || c.now - q.observedAt >= QUOTE_TTL_MS)
    throw new PhoenixWriteError('staleQuote', 'Refresh the Phoenix quote before continuing');
  const slip = checkSlippageBps(q.request.maxSlippageBps);
  const symbol = q.request.symbol;
  const pin = PHOENIX_MARKET_PINS[symbol];
  const traderPda = phoenixTraderAddress(e.vault, 0, 0);
  const usdcAta = associatedTokenAddress(e.vault, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(e.vault, PHOENIX_CANONICAL_MINT);

  const { exchange, extras: [traderAcc, mapAcc, usdcAtaAcc, bookAcc] } =
    await readVerifiedExchangeWith(c, [traderPda, PHOENIX_PERP_ASSET_MAP, usdcAta, pin.market]);
  const trader = verifyTraderAccount(
    traderAcc ?? null,
    e.vault,
    TRADER_CAPABILITY.CAN_PLACE_MARKET | TRADER_CAPABILITY.CAN_RISK_INCREASE,
  );
  if (!mapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const map = decodePerpAssetMapFull(mapAcc);
  const { market, book } = tradingMarket(symbol, map, bookAcc);
  const fresh = quoteAt(c.now, q.request, market, book.defaultTakerFeeMicro);
  // A price tick within the user's band is fine only if it preserves the reviewed lot
  // count and does not raise the fee. Never silently resize the reviewed instruction.
  if (compare(fresh.sizeBase, q.sizeBase) !== 0 || compare(fresh.feeUsd, q.feeUsd) > 0 ||
      (q.request.side === 'long' ? compare(fresh.expectedPrice, q.limitPrice) > 0 : compare(fresh.expectedPrice, q.limitPrice) < 0)) {
    throw new PhoenixWriteError('staleQuote', 'Phoenix size, price or fee changed. Refresh the quote');
  }

  const expectedTicks = exactPriceTicks(q.expectedPrice, market.tickSize, market.baseLotDecimals);
  const limitTicks = exactPriceTicks(q.limitPrice, market.tickSize, market.baseLotDecimals);
  const buy = q.request.side === 'long';
  if (
    (buy && (limitTicks < expectedTicks || limitTicks * BPS > expectedTicks * (BPS + slip)))
    || (!buy && (limitTicks > expectedTicks || limitTicks * BPS < expectedTicks * (BPS - slip)))
  ) {
    throw new PhoenixWriteError('priceBandViolation', 'Quoted limit price lies outside declared slippage band');
  }

  const numBaseLots = exactBaseLots(q.sizeBase, market.baseLotDecimals);
  const requestedCollateral = usdToQuoteLots(q.request.collateralUsd, 'towardZero');
  const freeCollateral = trader.quoteLotCollateral > trader.lockedDepositQuoteLots
    ? trader.quoteLotCollateral - trader.lockedDepositQuoteLots
    : 0n;
  const shortfall = requestedCollateral > freeCollateral
    ? requestedCollateral - freeCollateral
    : 0n;

  const instructions: Ix[] = [];
  if (shortfall > 0n) {
    if ((trader.capabilityFlags & TRADER_CAPABILITY.CAN_DEPOSIT) === 0) {
      throw new PhoenixWriteError('capabilityDenied', 'Phoenix trader account cannot deposit collateral');
    }
    verifyUsdcFundingAccount(usdcAtaAcc ?? null, e.vault, shortfall);
    instructions.push(
      kitToIx(buildCreateAssociatedTokenAccountKitIx({
        payer: e.vault,
        owner: e.vault,
        mint: PHOENIX_CANONICAL_MINT,
        ata: phoenixAta,
      })),
      kitToIx(buildEmberDepositKitIx({
        owner: e.vault,
        amount: shortfall,
        usdcTokenAccount: usdcAta,
        phoenixTokenAccount: phoenixAta,
      })),
      kitToIx(buildDepositFundsKitIx({
        trader: e.vault,
        traderAccount: traderPda,
        traderTokenAccount: phoenixAta,
        amount: shortfall,
        globalTraderIndex: exchange.globalTraderIndex,
        activeTraderBuffer: exchange.activeTraderBuffer,
      })),
    );
  }

  instructions.push(
    kitToIx(buildPlaceMarketOrderKitIx({
      trader: e.vault,
      traderAccount: traderPda,
      orderbook: pin.market,
      splineCollection: pin.spline,
      globalTraderIndex: exchange.globalTraderIndex,
      activeTraderBuffer: exchange.activeTraderBuffer,
      orderPacket: {
        side: buy ? PHOENIX_ORDER_SIDE.Bid : PHOENIX_ORDER_SIDE.Ask,
        priceInTicks: limitTicks,
        numBaseLots,
        numQuoteLots: null,
        minBaseLotsToFill: numBaseLots,
        minQuoteLotsToFill: 1n,
        selfTradeBehavior: PHOENIX_SELF_TRADE.Abort,
        matchLimit: null,
        clientOrderId: BigInt(e.transactionIndex),
        lastValidSlot: null,
        orderFlags: PHOENIX_ORDER_FLAGS.None,
        cancelExisting: false,
      },
    })),
  );

  return finalizePlan(instructions, e, {
    priceBand: {
      limitPrice: ticksToUsd(limitTicks, market.tickSize, market.baseLotDecimals),
      referencePrice: q.expectedPrice,
      bandBps: q.request.maxSlippageBps,
    },
  });
};

/** Builds a reduce-only Phoenix market close plan for fraction in `(0, 1]`. */
export const buildClose: PerpsVenue['buildClose'] = async (c, p, fraction, maxSlippageBps, e) => {
  PerpPositionSchema.parse(p);
  checkBuildEnv(e);
  const slip = checkSlippageBps(maxSlippageBps);
  if (p.venue !== 'phoenix' || p.owner !== e.vault) {
    throw new PhoenixWriteError('positionMismatch', 'Position does not belong to this vault and venue');
  }
  if (!SYMBOLS.includes(p.symbol as PerpSymbol)) {
    throw new PhoenixWriteError('unsupportedMarket', `Unsupported Phoenix market ${p.symbol}`);
  }
  if (compare(fraction, '0') <= 0 || compare(fraction, '1') > 0) {
    throw new RangeError('Close fraction must be in (0, 1]');
  }

  const symbol = p.symbol as PerpSymbol;
  const pin = PHOENIX_MARKET_PINS[symbol];
  const traderPda = phoenixTraderAddress(e.vault, 0, 0);
  if (p.account !== traderPda) throw new PhoenixWriteError('traderIdentityMismatch', 'Position account differs from vault trader PDA');

  const { exchange, extras: [traderAcc, mapAcc, bookAcc] } = await readVerifiedExchangeWith(c, [traderPda, PHOENIX_PERP_ASSET_MAP, pin.market]);
  const trader = verifyTraderAccount(traderAcc ?? null, e.vault, TRADER_CAPABILITY.CAN_PLACE_MARKET);
  if (!mapAcc) throw new PhoenixWriteError('missingAssetMap', 'Phoenix PerpAssetMap account is missing');
  const map = decodePerpAssetMapFull(mapAcc);
  const { market } = tradingMarket(symbol, map, bookAcc);

  const pos = trader.positions.find((entry) => entry.assetId === pin.assetId);
  if (!pos || pos.baseLotPosition === 0n) throw new PhoenixWriteError('noOpenPosition', `No open ${symbol} position to close`);
  const actualSide = pos.baseLotPosition > 0n ? 'long' : 'short';
  if (actualSide !== p.side) throw new PhoenixWriteError('sideMismatch', `Position side mismatch on ${symbol}`);

  const absLots = pos.baseLotPosition < 0n ? -pos.baseLotPosition : pos.baseLotPosition;
  if (exactBaseLots(p.sizeBase, market.baseLotDecimals) !== absLots)
    throw new PhoenixWriteError('sizeMismatch', 'Phoenix position size changed. Refresh positions');
  const closeLots = BigInt(toRaw(multiply(absLots.toString(), fraction), 0, 'floor'));
  if (closeLots <= 0n) throw new PhoenixWriteError('belowMinLot', 'Requested close fraction rounds below one base lot');

  // Closing a short buys (Bid, upper limit rounds down inside band); closing a long sells (Ask, lower limit rounds up).
  const buyToClose = p.side === 'short';
  const limitTicks = buyToClose
    ? (market.markTicks * (BPS + slip)) / BPS
    : divCeil(market.markTicks * (BPS - slip), BPS);
  if (limitTicks <= 0n) throw new PhoenixWriteError('invalidPriceBand', 'Close slippage produces a non-positive limit price');

  const ix = kitToIx(buildPlaceMarketOrderKitIx({
    trader: e.vault,
    traderAccount: traderPda,
    orderbook: pin.market,
    splineCollection: pin.spline,
    globalTraderIndex: exchange.globalTraderIndex,
    activeTraderBuffer: exchange.activeTraderBuffer,
    orderPacket: {
      side: buyToClose ? PHOENIX_ORDER_SIDE.Bid : PHOENIX_ORDER_SIDE.Ask,
      priceInTicks: limitTicks,
      numBaseLots: closeLots,
      numQuoteLots: null,
      minBaseLotsToFill: closeLots,
      minQuoteLotsToFill: 1n,
      selfTradeBehavior: PHOENIX_SELF_TRADE.Abort,
      matchLimit: null,
      clientOrderId: BigInt(e.transactionIndex),
      lastValidSlot: null,
      orderFlags: PHOENIX_ORDER_FLAGS.ReduceOnly,
      cancelExisting: false,
    },
  }));

  return finalizePlan([ix], e, {
    priceBand: {
      limitPrice: ticksToUsd(limitTicks, market.tickSize, market.baseLotDecimals),
      referencePrice: market.markPrice,
      bandBps: maxSlippageBps,
    },
  });
};

function assembleWithdrawPlan(params: {
  exchange: VerifiedExchangeContext;
  trader: DecodedTrader;
  usdcAtaAcc: AccountInfo | null;
  phoenixAtaAcc: AccountInfo | null;
  traderPda: Address;
  usdcAta: Address;
  phoenixAta: Address;
  amount: bigint;
  e: BuildEnv;
}): InnerPlan {
  const { exchange, trader, usdcAtaAcc, phoenixAtaAcc, traderPda, usdcAta, phoenixAta, amount, e } = params;
  const withdrawable = trader.quoteLotCollateral - trader.lockedDepositQuoteLots;
  if (withdrawable < amount) {
    throw new PhoenixWriteError('insufficientCollateral', 'Requested withdrawal exceeds available Phoenix collateral');
  }
  verifyUsdcFundingAccount(usdcAtaAcc, e.vault, 0n);

  const instructions: Ix[] = [];
  if (!phoenixAtaAcc) {
    instructions.push(kitToIx(buildCreateAssociatedTokenAccountKitIx({
      payer: e.vault,
      owner: e.vault,
      mint: PHOENIX_CANONICAL_MINT,
      ata: phoenixAta,
    })));
  } else {
    const phx = decodeSplTokenAccount(phoenixAtaAcc);
    if (!phx.initialized || phx.mint !== PHOENIX_CANONICAL_MINT || phx.owner !== e.vault) {
      throw new PhoenixWriteError('invalidPhoenixAta', 'Vault Phoenix-token account failed validation');
    }
  }

  instructions.push(
    kitToIx(buildSplTokenApproveKitIx({
      owner: e.vault,
      tokenAccount: phoenixAta,
      delegate: PHOENIX_EMBER_STATE,
      amount,
    })),
    kitToIx(buildWithdrawFundsKitIx({
      trader: e.vault,
      traderAccount: traderPda,
      destinationTokenAccount: phoenixAta,
      amount,
      globalTraderIndex: exchange.globalTraderIndex,
      activeTraderBuffer: exchange.activeTraderBuffer,
    })),
    kitToIx(buildEmberWithdrawKitIx({
      owner: e.vault,
      amount,
      usdcTokenAccount: usdcAta,
      phoenixTokenAccount: phoenixAta,
    })),
  );

  return finalizePlan(instructions, e);
}

/**
 * Builds a Phoenix withdrawal plan:
 *   [optional CreatePhoenixAta] + SPL Approve(vaultPhx -> pinned Ember state) + WithdrawFunds + EmberWithdraw.
 */
export async function buildWithdraw(c: Ctx, amountUsd: Exact, e: BuildEnv): Promise<InnerPlan> {
  checkBuildEnv(e);
  const amount = usdToQuoteLots(amountUsd, 'towardZero');
  const traderPda = phoenixTraderAddress(e.vault, 0, 0);
  const usdcAta = associatedTokenAddress(e.vault, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(e.vault, PHOENIX_CANONICAL_MINT);

  const { exchange, extras: [traderAcc, usdcAtaAcc, phoenixAtaAcc] } = await readVerifiedExchangeWith(c, [
    traderPda,
    usdcAta,
    phoenixAta,
  ]);
  const trader = verifyTraderAccount(traderAcc ?? null, e.vault, TRADER_CAPABILITY.CAN_WITHDRAW);
  return assembleWithdrawPlan({
    exchange,
    trader,
    usdcAtaAcc: usdcAtaAcc ?? null,
    phoenixAtaAcc: phoenixAtaAcc ?? null,
    traderPda,
    usdcAta,
    phoenixAta,
    amount,
    e,
  });
}

export const buildCollateral: NonNullable<PerpsVenue['buildCollateral']> = async (c, p, direction, amountUsd, e) => {
  PerpPositionSchema.parse(p);
  if (p.venue !== 'phoenix' || p.owner !== e.vault) {
    throw new PhoenixWriteError('positionMismatch', 'Position does not belong to this vault and venue');
  }
  return direction === 'deposit' ? buildDeposit(c, amountUsd, e) : buildWithdraw(c, amountUsd, e);
};

/** Withdraws all available USDC collateral once every open Phoenix position has been closed. */
export const buildExit: NonNullable<PerpsVenue['buildExit']> = async (c, vault, e) => {
  checkBuildEnv(e);
  if (vault !== e.vault) throw new PhoenixWriteError('vaultMismatch', 'Exit vault does not match build environment');
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  const usdcAta = associatedTokenAddress(vault, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT);
  const { exchange, extras: [traderAcc, usdcAtaAcc, phoenixAtaAcc] } = await readVerifiedExchangeWith(c, [
    traderPda,
    usdcAta,
    phoenixAta,
  ]);
  const trader = verifyTraderAccount(traderAcc ?? null, vault, TRADER_CAPABILITY.CAN_WITHDRAW);
  if (trader.positions.some((p) => p.baseLotPosition !== 0n)) {
    throw new PhoenixWriteError('openPosition', 'Close every open Phoenix position before withdrawing all collateral');
  }
  const available = trader.quoteLotCollateral - trader.lockedDepositQuoteLots;
  if (available <= 0n) throw new PhoenixWriteError('noCollateral', 'No withdrawable Phoenix collateral');
  return assembleWithdrawPlan({
    exchange,
    trader,
    usdcAtaAcc: usdcAtaAcc ?? null,
    phoenixAtaAcc: phoenixAtaAcc ?? null,
    traderPda,
    usdcAta,
    phoenixAta,
    amount: available,
    e,
  });
};

/** Exact, immediate path only. Displayed margin is an accounting value. It is
 * never the source of the amount, and the submitter must still simulate both
 * the vault instructions and the outer proposal before requesting a signature. */
export interface PhoenixReturn {
  readonly vault: Address;
  readonly trader: Address;
  readonly usdcAta: Address;
  readonly phoenixAta: Address;
  readonly createsPhoenixAta: boolean;
  readonly slot: number;
  readonly amount: U64;
  readonly vaultUsdc: U64;
  readonly withdrawalFee: U64;
  readonly enqueuingFee: U64;
  readonly plan: InnerPlan;
}

export async function buildPhoenixReturn(c: Ctx, e: BuildEnv, minContextSlot = 0): Promise<PhoenixReturn> {
  checkBuildEnv(e);
  const { vault } = e;
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  const usdcAta = associatedTokenAddress(vault, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT);
  const { accounts, slot } = await verifiedSnapshot(c, [
    PHOENIX_GLOBAL_CONFIG, PHOENIX_GTI_HEADER, PHOENIX_ATB_HEADER, PHOENIX_WITHDRAW_QUEUE,
    traderPda, usdcAta, phoenixAta,
  ], minContextSlot);
  const exchange = exchangeFrom(accounts);
  const { globalConfig } = exchange;
  if (globalConfig.quoteDecimals !== 6) throw new Error('Phoenix collateral precision changed.');
  const [, , , queueAcc, traderAcc, usdcAcc, phxAcc] = accounts;
  if (!traderAcc || !queueAcc || !usdcAcc || phxAcc === undefined) {
    throw new Error('Check the Phoenix trader, withdrawal queue and vault USDC account before continuing.');
  }
  const trader = verifyTraderAccount(traderAcc, vault, TRADER_CAPABILITY.CAN_WITHDRAW);
  requireFlatTrader(traderAcc, trader);
  if (trader.lastDepositSlot + globalConfig.depositCooldownPeriodInSlots > BigInt(slot)) {
    throw new Error('The Phoenix deposit cooldown is still active. Refresh after the cooldown.');
  }
  const amount = trader.quoteLotCollateral;
  if (amount <= 0n) throw new Error('There is no positive Phoenix collateral to return.');
  const queue = readWithdrawQueue(queueAcc);
  if (queue.queued > 0n || amount > queue.remaining) {
    throw new Error('Phoenix may queue this withdrawal. Check any pending withdrawals and retry when immediate settlement is available.');
  }
  const vaultUsdc = checkReturnToken(usdcAcc, usdcAta, vault, PHOENIX_USDC_MINT);
  if (vaultUsdc + amount > 0xffff_ffff_ffff_ffffn) throw new Error('The vault token account cannot receive this amount.');
  if (phxAcc && checkReturnToken(phxAcc, phoenixAta, vault, PHOENIX_CANONICAL_MINT) !== 0n) {
    throw new Error('The vault already holds Phoenix tokens. Check any earlier withdrawals before continuing.');
  }
  const plan = assembleWithdrawPlan({
    exchange, trader, usdcAtaAcc: usdcAcc, phoenixAtaAcc: phxAcc, traderPda, usdcAta, phoenixAta, amount, e,
  });
  return Object.freeze({
    vault, trader: traderPda, usdcAta, phoenixAta, createsPhoenixAta: !phxAcc, slot, plan,
    amount: amount.toString(), vaultUsdc: vaultUsdc.toString(),
    withdrawalFee: queue.withdrawalFee.toString(), enqueuingFee: queue.enqueuingFee.toString(),
  });
}

/** G-X1b checks the whole atomic exit. Configured withdrawal fees do not
 * establish the amount redeemed. Only exact post-state supports this route. */
export function checkPhoenixReturnSimulation(draft: PhoenixReturn, result: SimulationResult): U64 {
  const { slot, accounts } = result;
  if (result.err !== null || !Number.isSafeInteger(slot) || slot < draft.slot ||
      accounts?.length !== 3 || accounts.some(a => !a || a.slot !== slot)) {
    throw new Error('Could not verify immediate Phoenix settlement. Refresh and check for a queue or a changed balance.');
  }
  const [traderAcc, usdcAcc, phxAcc] = accounts;
  const { vault } = draft;
  const trader = verifyTraderAccount(traderAcc!, vault, TRADER_CAPABILITY.CAN_WITHDRAW);
  requireFlatTrader(traderAcc!, trader);
  if (trader.address !== draft.trader || trader.quoteLotCollateral !== 0n ||
      checkReturnToken(phxAcc!, draft.phoenixAta, vault, PHOENIX_CANONICAL_MINT) !== 0n ||
      checkReturnToken(usdcAcc!, draft.usdcAta, vault, PHOENIX_USDC_MINT) !== BigInt(draft.vaultUsdc) + BigInt(draft.amount)) {
    throw new Error('The simulated withdrawal did not return the exact USDC amount to the vault.');
  }
  return draft.createsPhoenixAta ? phxAcc!.lamports : '0';
}

export const buildOuterPrelude: PerpsVenue['buildOuterPrelude'] = async () => ({
  instructions: [],
  lookupTables: [],
  computeUnitLimit: EXECUTE_CU_LIMIT,
});

export const settlement: PerpsVenue['settlement'] = async (c, _t, executeSig: Sig): Promise<Settlement> => {
  const [s] = await c.rpc.getSignatureStatuses([executeSig]);
  if (!s || !s.confirmationStatus || s.confirmationStatus === 'processed') {
    return { state: 'failed', code: 'executionUnconfirmed', retryable: true };
  }
  return s.err ? { state: 'failed', code: s.err, retryable: false } : { state: 'filled', fillSig: executeSig };
};

/** Creates the complete Phoenix `PerpsVenue` adapter (chain-only reads + web-only onboarding + write builders). */
type PhoenixVenue = PerpsVenue & { positionsWithEvidence: typeof positionsWithEvidence };
export function createPhoenixVenue(options: PhoenixOnboardingOptions = {}): PhoenixVenue {
  const onboarding = createPhoenixOnboarding(options);
  return Object.freeze({
    id: 'phoenix' as const,
    capabilities: PHOENIX_CAPABILITIES,
    onboarding,
    status,
    markets: marketsFromChain,
    quote,
    positions,
    positionsWithEvidence,
    buildOpen,
    buildClose,
    buildCollateral,
    buildExit,
    buildOuterPrelude,
    settlement,
    decode,
    explainError,
  } satisfies PhoenixVenue);
}
