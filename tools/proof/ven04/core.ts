/**
 * Product-path helpers for VEN-04b: live Percolator open -> close -> exit -> sweep proof
 * on the R1 Squads v4 multisig using OpenSquadron's product packages:
 *   @opensquadron/venue-percolator, @opensquadron/squads, @opensquadron/solana,
 *   @opensquadron/txcheck, @opensquadron/decode, @opensquadron/risk, @opensquadron/contracts.
 *
 * Where a product package refuses a bilateral co-signer or self-recipient execute step,
 * this module invokes the package first so the exact refusal is captured and recorded,
 * then builds/checks the minimal fallback with full txcheck wire/PDA/fee invariants.
 */
import { createHash } from 'node:crypto';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AddressLookupTableAccount } from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import type {
  AccountInfo,
  Address,
  AssetRef,
  DecodedAction,
  InnerPlan,
  Ix,
  OuterPrelude,
  PerpQuote,
  PreparedTx,
  ProposalStatus,
  ReadOptions,
  Reading,
  RiskFlag,
  Rpc,
  SignAction,
  SignIntent,
  SquadronSnapshot,
  U64,
  VerifiedRead,
} from '@opensquadron/contracts';
import {
  createDecoderRegistry,
  decodeInstructions,
  decodeStoredMessage,
  decompileStoredMessage,
  describe,
} from '@opensquadron/decode';
import type { DecodeContext, Description } from '@opensquadron/decode';
import { fromRaw, multiply, toRaw } from '@opensquadron/risk';
import {
  associatedTokenAddress,
  clampPriorityFee,
  DEFAULT_PRIORITY_FEE_CEILING_MICRO_LAMPORTS,
  DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  signingLookupTable,
  TOKEN_PROGRAM,
} from '@opensquadron/solana';
import type { Clock, ClockRead, PriorityFeeOptions } from '@opensquadron/solana';
import {
  decodeSquadsAccount,
  proposalStatus,
  squadronSnapshot,
} from '@opensquadron/squads';
import {
  decodePreparedTx,
  decodeTransactionAccount,
  decodeVaultMessage,
  encodeVaultMessage,
  ephemeralSignerPda,
  PACKET_DATA_SIZE,
  PRELUDE_PROGRAMS,
  proposalPda,
  sha256Hex,
  SQUADS_DISCRIMINATORS,
  SQUADS_PROGRAM_ID,
  squadsInstructionName,
  transactionPda,
  vaultPda,
  verifyPrepared,
} from '@opensquadron/txcheck';
import type { CheckedTx, TxCheckResult, TxRefusal } from '@opensquadron/txcheck';
import {
  PERCOLATOR_ADAPTER_ID,
  PERCOLATOR_AMM_CTX,
  PERCOLATOR_DEPLOY_SLOTS,
  PERCOLATOR_DEX,
  PERCOLATOR_FEEDS,
  PERCOLATOR_LP,
  PERCOLATOR_MARKETS,
  PERCOLATOR_MATCHER_ID,
  PERCOLATOR_PROGRAM_ID,
  PERCOLATOR_USDC,
} from '@opensquadron/venue-percolator';

export const SYSTEM_PROGRAM_ID: Address = '11111111111111111111111111111111';
export const COMPUTE_BUDGET_PROGRAM_ID: Address = 'ComputeBudget111111111111111111111111111111';
export const RENT_SYSVAR_ID: Address = 'SysvarRent111111111111111111111111111111111';
export const LOADER_UPGRADEABLE_ID: Address = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const PYTH_RECEIVER_ID: Address = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';

export const PUBLIC_ENDPOINTS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
] as const);

export const USDC_ASSET: AssetRef = Object.freeze({
  mint: PERCOLATOR_USDC,
  symbol: 'USDC',
  decimals: 6,
});

export const PERCOLATOR_DEX_VAULT: Address = PublicKey.findProgramAddressSync(
  [Buffer.from('dvlt'), new PublicKey(PERCOLATOR_DEX).toBuffer()],
  new PublicKey(PERCOLATOR_PROGRAM_ID),
)[0].toBase58();

/** R1 squadron and rig addresses recorded in proof/rig.json and proof/rig-keys.json. */
export const R1 = Object.freeze({
  multisig: '3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi' as Address,
  vault: '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J' as Address,
  vaultIndex: 0,
  vaultUsdcAta: associatedTokenAddress(
    '72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J',
    PERCOLATOR_USDC,
    TOKEN_PROGRAM,
  ),
  rig: 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY' as Address,
  rigUsdcAta: associatedTokenAddress(
    'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY',
    PERCOLATOR_USDC,
    TOKEN_PROGRAM,
  ),
  threshold: 1,
  timeLockSec: 0,
});

/** Binding real-funds spending and priority-fee caps for VEN-04b. */
export const CAPS = Object.freeze({
  peakLamports: 40_000_000n, // 0.04 SOL peak out at any moment
  peakUsdc: 4_000_000n, // 4.00 USDC peak out at any moment
  netEndLamports: 10_000_000n, // 0.01 SOL net outflow at end
  netEndUsdc: 50_000n, // 0.05 USDC net outflow at end
  maxPriorityFeeLamports: 20_000n, // at most 20,000 lamports per tx
  vaultDepositUsdc: 3_000_000n, // 3.00 USDC deposited into vault portfolio
  vaultReturnToleranceUsdc: 50_000n, // 0.05 USDC tolerance on vault return
  tradeQtyRaw: 100n, // 0.0001 BTC
  portfolioSpace: 976,
  minRentExemptSystemLamports: 890_880n,
});

export const ADL_ONE = 1_000_000_000n;
export const RAMP_FRONT_COOLDOWN = 150n;
export const SIDE_LONG = 1;
export const SIDE_SHORT = 2;

export const PRIORITY_FEE_BOUNDS: PriorityFeeOptions = Object.freeze({
  floorMicroLamports: DEFAULT_PRIORITY_FEE_FLOOR_MICRO_LAMPORTS,
  ceilingMicroLamports: '40000',
});

export type SigningRpc = Rpc & {
  readClock(o?: ReadOptions): Promise<ClockRead>;
  getPriorityFee?(writableAccounts?: Address[], percentile?: number, o?: PriorityFeeOptions): Promise<Reading<U64>>;
};

export interface BalanceSnapshot {
  rigLamports: string;
  rigUsdcRaw: string;
  r1VaultLamports: string;
  r1VaultUsdcRaw: string;
  r1TxIndex: string;
  slots: number[];
}

export interface WordingLineSet {
  key: string;
  title: string;
  lines: string[];
}

export interface DecodedBundle {
  actions: DecodedAction[];
  flags: RiskFlag[];
  wording: WordingLineSet[];
  venueActions?: DecodedAction[];
  venueWording?: WordingLineSet[];
  stockStoredFlags?: RiskFlag[];
  privilegeUnionNormalized?: boolean;
}

export interface VerifySummary {
  ok: boolean;
  mode: 'txcheck-native' | 'txcheck-refused-then-audited-fallback';
  action?: string;
  purpose?: string;
  size?: number;
  version?: 'legacy' | 0;
  feePayer?: Address;
  signers?: Address[];
  squadsInstructions?: string[];
  preludePrograms?: Address[];
  computeBudget?: CheckedTx['computeBudget'];
  refusal?: TxRefusal;
  allowedCoSigner?: Address;
  fallbackChecks?: {
    canonicalWireDecode: boolean;
    sizeWithinPacketLimit: boolean;
    feePayerMatches: boolean;
    singleOuterSigner: boolean;
    pdasVerified: boolean;
    payloadHashMatches: boolean;
    preludeVerified: boolean;
    priorityFeeWithinCap: boolean;
  };
}

export interface SigningCheckResult {
  endpoints: [string, string];
  slot: number;
  minContextSlot: number;
  multisig: Address;
  index: U64;
  proposalPda: Address;
  transactionPda: Address;
  vaultIndex: number;
  vault: Address;
  ephemeralSigners: number;
  status: ProposalStatus;
  stale: boolean;
  statusAt: number;
  executableAt?: number;
  threshold: number;
  timeLockSec: number;
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  lookupTables: {
    declared: Address[];
    validated: boolean;
    count: number;
  };
  clock: {
    match: boolean;
    endpoints: [string, string];
    slots: [number, number];
    clock: Clock;
  };
  readVerified: VerifiedRead;
  decoded: DecodedBundle;
  payload: Uint8Array;
  payloadHash: string;
  transactionAccount: Uint8Array;
  transactionAccountHash: string;
}

export interface AnnotatedSignature {
  signature: string;
  programId: Address;
  signer: Address;
  expectedError: null | string | Record<string, unknown>;
  expectedErrorName?: string;
}

export interface OutflowTotals {
  lamports: bigint;
  usdc: bigint;
  peakLamports: bigint;
  peakUsdc: bigint;
}

export interface ParsedPercolatorMarket {
  magic: number;
  status: number;
  deficitMode: number;
  marketId: bigint;
  markPrice: bigint;
  lastOracleSlot: bigint;
  maxStaleness: bigint;
  rampSlot: bigint;
  imBps: bigint;
  mmBps: bigint;
  tradeFeeBps: bigint;
  maxMoveBps: bigint;
  oiLong: bigint;
  oiShort: bigint;
  rawBasisLong: bigint;
  rawBasisShort: bigint;
  adlLong: bigint;
  adlShort: bigint;
}

export interface ParsedPercolatorPortfolio {
  magic: number;
  legCount: number;
  totalLockedMm: bigint;
  dex: Address;
  owner: Address;
  capital: bigint;
  matcherCtx: Address;
  legs: Array<{
    slot: number;
    side: number;
    marketId: bigint;
    market: Address;
    rawBasis: bigint;
    posPnl: bigint;
    lockedMm: bigint;
  }>;
}

export function sha256Buffer(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(b64, 'base64'));
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b <= 0n) throw new RangeError('Divisor must be positive');
  return (a + b - 1n) / b;
}

export function formatRaw6(raw: bigint): string {
  return raw < 0n ? `-${fromRaw((-raw).toString(), 6)}` : fromRaw(raw.toString(), 6);
}

export function tokenAccountAmount(account: AccountInfo | null | undefined): string {
  if (!account) return '0';
  const buf = Buffer.from(account.dataB64, 'base64');
  if (buf.length < 72) throw new Error(`Invalid SPL token account data length ${buf.length}`);
  return buf.readBigUInt64LE(64).toString();
}

export function isOnCurveAddress(address: Address): boolean {
  return PublicKey.isOnCurve(new PublicKey(address).toBytes());
}

export function parsePercolatorMarket(buf: Uint8Array): ParsedPercolatorMarket {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 304) throw new Error(`Invalid Percolator market length ${b.length}`);
  const u = (o: number) => b.readBigUInt64LE(o);
  return {
    magic: b.readUInt32LE(0),
    status: b[4]!,
    deficitMode: b[5]!,
    marketId: u(8),
    markPrice: u(112),
    lastOracleSlot: u(120),
    maxStaleness: u(144),
    rampSlot: u(152),
    imBps: u(160),
    mmBps: u(168),
    tradeFeeBps: u(184),
    maxMoveBps: u(192),
    oiLong: u(256),
    oiShort: u(264),
    rawBasisLong: u(272),
    rawBasisShort: u(280),
    adlLong: u(288),
    adlShort: u(296),
  };
}

export function parsePercolatorPortfolio(buf: Uint8Array): ParsedPercolatorPortfolio {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length !== CAPS.portfolioSpace) {
    throw new Error(`Invalid Percolator portfolio length ${b.length}`);
  }
  const legs: ParsedPercolatorPortfolio['legs'] = [];
  for (let i = 0; i < 8; i++) {
    const o = 144 + 104 * i;
    if (o + 104 > b.length) break;
    if (b[o] === 0) continue;
    legs.push({
      slot: i,
      side: b[o + 1]!,
      marketId: b.readBigUInt64LE(o + 8),
      market: new PublicKey(b.subarray(o + 16, o + 48)).toBase58(),
      rawBasis: b.readBigUInt64LE(o + 48),
      posPnl: b.readBigInt64LE(o + 64),
      lockedMm: b.readBigUInt64LE(o + 96),
    });
  }
  return {
    magic: b.readUInt32LE(0),
    legCount: b[4]!,
    totalLockedMm: b.readBigUInt64LE(16),
    dex: new PublicKey(b.subarray(24, 56)).toBase58(),
    owner: new PublicKey(b.subarray(56, 88)).toBase58(),
    capital: b.readBigUInt64LE(88),
    matcherCtx: new PublicKey(b.subarray(112, 144)).toBase58(),
    legs,
  };
}

export function serializePortfolio(p: ParsedPercolatorPortfolio | null) {
  if (!p) return null;
  return {
    owner: p.owner,
    ownerOffCurve: !isOnCurveAddress(p.owner),
    capital: p.capital.toString(),
    capitalUsdc: formatRaw6(p.capital),
    legCount: p.legCount,
    totalLockedMm: p.totalLockedMm.toString(),
    matcherCtx: p.matcherCtx,
    legs: p.legs.map((l) => ({
      slot: l.slot,
      side: l.side === SIDE_LONG ? 'long' : l.side === SIDE_SHORT ? 'short' : String(l.side),
      marketId: l.marketId.toString(),
      market: l.market,
      rawBasis: l.rawBasis.toString(),
      posPnl: l.posPnl.toString(),
      lockedMm: l.lockedMm.toString(),
    })),
  };
}

export function parseAmmCtx(buf: Uint8Array): { magic: number; paused: number; marketCount: number } {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 208) throw new Error(`Invalid Percolator AMM ctx length ${b.length}`);
  return { magic: b.readUInt32LE(0), paused: b[200]!, marketCount: b[201]! };
}

export function summarizeMarket(
  market: ParsedPercolatorMarket,
  slot: bigint,
  lpPortfolio: ParsedPercolatorPortfolio,
  ammPaused: number,
) {
  const ramping =
    (market.rampSlot !== 0n && slot >= market.rampSlot && slot - market.rampSlot <= RAMP_FRONT_COOLDOWN) ||
    market.adlLong < ADL_ONE ||
    market.adlShort < ADL_ONE;
  const lpLeg = lpPortfolio.legs.find((l) => l.marketId === market.marketId);
  const lpSide = lpLeg ? lpLeg.side : 0;
  const lpInv = lpLeg ? lpLeg.rawBasis : 0n;
  const signedInv = lpSide === SIDE_LONG ? lpInv : lpSide === SIDE_SHORT ? -lpInv : 0n;
  const reducingBuy = lpSide === SIDE_LONG && lpInv > 0n;
  const closeOfShortAllowed = reducingBuy || (ammPaused === 0 && !ramping);
  const oracleAgeSlots = slot >= market.lastOracleSlot ? slot - market.lastOracleSlot : -1n;
  return {
    status: market.status,
    deficitMode: market.deficitMode,
    marketId: market.marketId.toString(),
    markPrice: market.markPrice.toString(),
    markPriceUsd: formatRaw6(market.markPrice),
    lastOracleSlot: market.lastOracleSlot.toString(),
    oracleAgeSlots: oracleAgeSlots.toString(),
    maxStaleness: market.maxStaleness.toString(),
    rampSlot: market.rampSlot.toString(),
    imBps: market.imBps.toString(),
    mmBps: market.mmBps.toString(),
    tradeFeeBps: market.tradeFeeBps.toString(),
    oiLong: market.oiLong.toString(),
    oiShort: market.oiShort.toString(),
    rawBasisLong: market.rawBasisLong.toString(),
    rawBasisShort: market.rawBasisShort.toString(),
    adlLong: market.adlLong.toString(),
    adlShort: market.adlShort.toString(),
    ramping,
    ammSide: lpSide === SIDE_LONG ? 'long' : lpSide === SIDE_SHORT ? 'short' : 'flat',
    ammInventoryRaw: signedInv.toString(),
    ammInventory: formatRaw6(signedInv),
    closeOfShortAllowed,
  };
}

/** Exact rent exemption for a 976-byte Percolator portfolio from verified SysvarRent bytes. */
export function computePortfolioRent(rentSysvarAccount: AccountInfo | null | undefined): bigint {
  if (!rentSysvarAccount || rentSysvarAccount.owner !== 'Sysvar1111111111111111111111111111111111111') {
    throw new Error('Missing or invalid SysvarRent account');
  }
  const b = Buffer.from(rentSysvarAccount.dataB64, 'base64');
  if (b.length !== 17) throw new Error(`Invalid SysvarRent length ${b.length}`);
  const threshold = b.readDoubleLE(8);
  if (!Number.isFinite(threshold) || threshold <= 0) throw new Error('Invalid SysvarRent threshold');
  return BigInt(
    toRaw(multiply(((BigInt(CAPS.portfolioSpace) + 128n) * b.readBigUInt64LE(0)).toString(), threshold.toString()), 0, 'ceil'),
  );
}

/** Exact notional USD string that maps to `qtyRaw` atoms in createPercolatorReader().quote(). */
export function computeExactNotionalUsdForQty(markPriceRaw: bigint, qtyRaw: bigint = CAPS.tradeQtyRaw): string {
  if (markPriceRaw <= 0n || qtyRaw <= 0n) throw new RangeError('Mark price and qty must be positive');
  const notionalRaw = ceilDiv(qtyRaw * markPriceRaw, 1_000_000n);
  return fromRaw(notionalRaw.toString(), 6);
}

/**
 * Tightens a PerpQuote's limitPrice inward (ceil for short, floor for long) so it satisfies
 * packages/venue-percolator/src/write/builders.ts:64-65 when reader.ts:114-115 rounded outward by 1 atom.
 */
export function tightenQuoteLimitInward(quote: PerpQuote): PerpQuote {
  const ref = BigInt(toRaw(quote.expectedPrice, 6, 'towardZero'));
  const slip = BigInt(quote.request.maxSlippageBps);
  const limit =
    quote.request.side === 'long'
      ? (ref * (10_000n + slip)) / 10_000n
      : ceilDiv(ref * (10_000n - slip), 10_000n);
  return { ...quote, limitPrice: fromRaw(limit.toString(), 6) };
}

/** Counterparty deposit keeping peak USDC <= 4.00 USDC while maintaining IM + fee + price headroom. */
export function computeBilateralCounterpartyDeposit(
  market: Pick<ParsedPercolatorMarket, 'markPrice' | 'imBps' | 'tradeFeeBps'>,
  qtyRaw: bigint = CAPS.tradeQtyRaw,
) {
  const notionalMicro = ceilDiv(qtyRaw * market.markPrice, 1_000_000n);
  const imMicro = ceilDiv(notionalMicro * market.imBps, 10_000n);
  const feeMicro = ceilDiv(notionalMicro * market.tradeFeeBps, 10_000n);
  const minRequired = imMicro + feeMicro;
  const maxAllowedByCap = CAPS.peakUsdc - CAPS.vaultDepositUsdc; // 1_000_000n
  let deposit = 950_000n;
  if (deposit < minRequired + 250_000n) deposit = maxAllowedByCap;
  if (deposit < minRequired + 50_000n) {
    throw new Error(
      `BTC mark price too high for 4 USDC peak cap: required IM+fee=${minRequired}, max counterparty deposit=${maxAllowedByCap}`,
    );
  }
  return { notionalMicro, imMicro, feeMicro, minRequired, deposit };
}

export function checkPeakSpendingCap(running: { lamports: bigint; usdc: bigint }, planned: { lamports: bigint; usdc: bigint }): void {
  const nextLamports = running.lamports + planned.lamports;
  const nextUsdc = running.usdc + planned.usdc;
  if (nextLamports > CAPS.peakLamports) {
    throw new Error(
      `PEAK_SOL_CAP_EXCEEDED: running=${running.lamports} + planned=${planned.lamports} = ${nextLamports} > cap=${CAPS.peakLamports}`,
    );
  }
  if (nextUsdc > CAPS.peakUsdc) {
    throw new Error(
      `PEAK_USDC_CAP_EXCEEDED: running=${running.usdc} + planned=${planned.usdc} = ${nextUsdc} > cap=${CAPS.peakUsdc}`,
    );
  }
}

export function checkEndNetCap(netLamports: bigint, netUsdc: bigint): void {
  if (netLamports > CAPS.netEndLamports) {
    throw new Error(`END_SOL_CAP_EXCEEDED: net=${netLamports} > cap=${CAPS.netEndLamports}`);
  }
  if (netUsdc > CAPS.netEndUsdc) {
    throw new Error(`END_USDC_CAP_EXCEEDED: net=${netUsdc} > cap=${CAPS.netEndUsdc}`);
  }
}

export function summarizeOwnerScan(portfolios: ReadonlyArray<{ portfolio: Address; owner: Address }>) {
  const uniqueOwners = new Set<Address>();
  const offCurve: Array<{ portfolio: Address; owner: Address }> = [];
  const ownedByR1Vault: Address[] = [];
  const ownedByRig: Address[] = [];
  for (const item of portfolios) {
    uniqueOwners.add(item.owner);
    if (!isOnCurveAddress(item.owner)) offCurve.push({ portfolio: item.portfolio, owner: item.owner });
    if (item.owner === R1.vault) ownedByR1Vault.push(item.portfolio);
    if (item.owner === R1.rig) ownedByRig.push(item.portfolio);
  }
  offCurve.sort((a, b) => a.portfolio.localeCompare(b.portfolio));
  ownedByR1Vault.sort();
  ownedByRig.sort();
  return {
    portfolioCount: portfolios.length,
    uniqueOwnerCount: uniqueOwners.size,
    offCurveCount: offCurve.length,
    offCurve,
    ownedByR1Vault,
    ownedByRig,
  };
}

export function assertR1Squadron(snapshot: SquadronSnapshot, expected: { multisig?: Address; vault?: Address; member?: Address } = {}): void {
  const multisig = expected.multisig ?? R1.multisig;
  const vault = expected.vault ?? R1.vault;
  const member = expected.member ?? R1.rig;
  if (snapshot.multisig !== multisig) throw new Error(`Unexpected multisig ${snapshot.multisig}`);
  if (snapshot.threshold !== R1.threshold) throw new Error(`Expected threshold ${R1.threshold}, got ${snapshot.threshold}`);
  if (snapshot.timeLockSec !== R1.timeLockSec) throw new Error(`Expected timeLockSec ${R1.timeLockSec}, got ${snapshot.timeLockSec}`);
  if (snapshot.configAuthority !== null) throw new Error(`Expected autonomous multisig, got configAuthority=${snapshot.configAuthority}`);
  if (snapshot.rentCollector !== vault) throw new Error(`Expected rentCollector ${vault}, got ${String(snapshot.rentCollector)}`);
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address;
  if (vault0 !== vault) throw new Error(`Expected vault 0 ${vault}, got ${String(vault0)}`);
  if (snapshot.members.length !== 1) throw new Error(`Expected 1 R1 member, got ${snapshot.members.length}`);
  const m = snapshot.members[0]!;
  if (m.key !== member || !m.initiate || !m.vote || !m.execute) {
    throw new Error(`Unexpected R1 member permissions: ${JSON.stringify(m)}`);
  }
}

export function toSdkInstruction(ix: Ix): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(ix.dataB64, 'base64'),
  });
}

export function fromSdkInstruction(ix: TransactionInstruction): Ix {
  return {
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    dataB64: Buffer.from(ix.data).toString('base64'),
  };
}

/** Counterparty Percolator portfolio instructions (op 5, 6, 7, 10, 19) for bilateral rig scaffolding. */
export function buildCounterpartySetupIxs(
  cpPortfolio: Address,
  cpOwner: Address,
  cpUsdcAta: Address,
  rentLamports: bigint,
  depositUsdcRaw: bigint,
): Ix[] {
  const w = (pubkey: Address, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
  const r = (pubkey: Address, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
  const createIx = fromSdkInstruction(
    SystemProgram.createAccount({
      fromPubkey: new PublicKey(cpOwner),
      newAccountPubkey: new PublicKey(cpPortfolio),
      lamports: Number(rentLamports),
      space: CAPS.portfolioSpace,
      programId: new PublicKey(PERCOLATOR_PROGRAM_ID),
    }),
  );
  const initIx: Ix = {
    programId: PERCOLATOR_PROGRAM_ID,
    keys: [w(PERCOLATOR_DEX), w(cpPortfolio), r(cpOwner, true)],
    dataB64: Buffer.from([5]).toString('base64'),
  };
  const depBuf = Buffer.alloc(9);
  depBuf[0] = 6;
  depBuf.writeBigUInt64LE(depositUsdcRaw, 1);
  const depositIx: Ix = {
    programId: PERCOLATOR_PROGRAM_ID,
    keys: [
      w(PERCOLATOR_DEX),
      w(cpPortfolio),
      r(cpOwner, true),
      w(cpUsdcAta),
      r(PERCOLATOR_USDC),
      w(PERCOLATOR_DEX_VAULT),
      r(TOKEN_PROGRAM),
    ],
    dataB64: depBuf.toString('base64'),
  };
  return [createIx, initIx, depositIx];
}

export function buildCounterpartyExitIxs(
  cpPortfolio: Address,
  cpOwner: Address,
  cpUsdcAta: Address,
  withdrawUsdcRaw: bigint,
): Ix[] {
  const w = (pubkey: Address, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
  const r = (pubkey: Address, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
  const out: Ix[] = [];
  if (withdrawUsdcRaw > 0n) {
    const wdBuf = Buffer.alloc(9);
    wdBuf[0] = 7;
    wdBuf.writeBigUInt64LE(withdrawUsdcRaw, 1);
    out.push({
      programId: PERCOLATOR_PROGRAM_ID,
      keys: [
        w(PERCOLATOR_DEX),
        w(cpPortfolio),
        r(cpOwner, true),
        w(cpUsdcAta),
        r(PERCOLATOR_USDC),
        w(PERCOLATOR_DEX_VAULT),
        r(TOKEN_PROGRAM),
      ],
      dataB64: wdBuf.toString('base64'),
    });
  }
  out.push({
    programId: PERCOLATOR_PROGRAM_ID,
    keys: [w(cpPortfolio), r(cpOwner, true), w(cpOwner)],
    dataB64: Buffer.from([19]).toString('base64'),
  });
  return out;
}

export function buildRefreshLegIx(market: Address, portfolio: Address): Ix {
  return {
    programId: PERCOLATOR_PROGRAM_ID,
    keys: [
      { pubkey: PERCOLATOR_DEX, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: portfolio, isSigner: false, isWritable: true },
    ],
    dataB64: Buffer.from([10, 0]).toString('base64'),
  };
}

/** Owner-signed RefreshLeg (op 10, optFlag 1 = forceHaircut) for settling flat-leg posPnl on a ramping market. */
export function buildForceHaircutRefreshIx(market: Address, portfolio: Address, owner: Address): Ix {
  return {
    programId: PERCOLATOR_PROGRAM_ID,
    keys: [
      { pubkey: PERCOLATOR_DEX, isSigner: false, isWritable: true },
      { pubkey: market, isSigner: false, isWritable: true },
      { pubkey: portfolio, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    dataB64: Buffer.from([10, 1]).toString('base64'),
  };
}

/** Sweep plan returning exact USDC + exact SOL from vault back to rig. */
export function buildSweepInnerPlan(input: {
  vault: Address;
  vaultUsdcAta: Address;
  rig: Address;
  rigUsdcAta: Address;
  sweepUsdcRaw: bigint;
  sweepSolLamports: bigint;
}): InnerPlan {
  const ixs: Ix[] = [];
  if (input.sweepUsdcRaw > 0n) {
    ixs.push(
      fromSdkInstruction(
        createTransferCheckedInstruction(
          new PublicKey(input.vaultUsdcAta),
          new PublicKey(PERCOLATOR_USDC),
          new PublicKey(input.rigUsdcAta),
          new PublicKey(input.vault),
          input.sweepUsdcRaw,
          6,
        ),
      ),
    );
  }
  if (input.sweepSolLamports > 0n) {
    ixs.push(
      fromSdkInstruction(
        SystemProgram.transfer({
          fromPubkey: new PublicKey(input.vault),
          toPubkey: new PublicKey(input.rig),
          lamports: Number(input.sweepSolLamports),
        }),
      ),
    );
  }
  const decoded = decodeWithProductPackages(ixs);
  return {
    vaultIndex: 0,
    instructions: ixs,
    lookupTables: [],
    ephemeralSigners: 0,
    actions: decoded.actions,
  };
}

/** Compiles an InnerPlan into Squads compact vault message bytes using @opensquadron/txcheck. */
export function compileVaultMessage(plan: InnerPlan, vault: Address): Uint8Array {
  if (plan.lookupTables.length > 0) {
    throw new Error('Unexpected lookup tables in Percolator inner plan');
  }
  const instructions = plan.instructions.map(toSdkInstruction);
  const message = new TransactionMessage({
    payerKey: new PublicKey(vault),
    recentBlockhash: PublicKey.default.toBase58(),
    instructions,
  }).compileToV0Message();
  const numSigners = message.header.numRequiredSignatures;
  return encodeVaultMessage({
    numSigners,
    numWritableSigners: numSigners - message.header.numReadonlySignedAccounts,
    numWritableNonSigners:
      message.staticAccountKeys.length - numSigners - message.header.numReadonlyUnsignedAccounts,
    accountKeys: message.staticAccountKeys.map((k) => k.toBase58()),
    instructions: message.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accountIndexes: [...ix.accountKeyIndexes],
      data: Uint8Array.from(ix.data),
    })),
    addressTableLookups: [],
  });
}

export function defaultDecodeContext(): DecodeContext {
  return {
    assets: new Map<Address, AssetRef>([[PERCOLATOR_USDC, USDC_ASSET]]),
  };
}

export function toWording(actions: readonly DecodedAction[]): WordingLineSet[] {
  return actions.map((action) => {
    const d: Description = describe(action);
    return { key: d.key, title: d.title, lines: [...d.lines] };
  });
}

/**
 * Decodes instructions with stock @opensquadron/decode (which already registers decodePercolator)
 * and optionally also decodes with the venue's bilateral-aware decoder for comparison.
 */
export function decodeWithProductPackages(
  instructions: readonly Ix[],
  venueDecode?: (ix: Ix) => DecodedAction | null,
): DecodedBundle {
  const stock = decodeInstructions(instructions, defaultDecodeContext(), createDecoderRegistry());
  const out: DecodedBundle = {
    actions: stock.actions,
    flags: stock.flags,
    wording: toWording(stock.actions),
  };
  if (venueDecode) {
    const venueActions = instructions.map((ix, idx) => venueDecode(ix) ?? stock.actions[idx]!);
    out.venueActions = venueActions;
    out.venueWording = toWording(venueActions);
  }
  return out;
}

/**
 * Solana compiled messages (including Squads VaultTransaction messages) union `isSigner` and
 * `isWritable` across all instructions sharing a pubkey, and always mark `payerKey` (the vault)
 * as a writable signer. Both packages/decode/src/core/percolator.ts:32 and
 * packages/venue-percolator/src/write/decode.ts:11 check exact equality (`=== false`) on
 * `isWritable` / `isSigner`, so stored Squads messages decode to UNKNOWN_PROGRAM.
 *
 * This helper normalizes ONLY those Solana message-promoted privilege bits on Percolator core
 * instructions (never modifying programId, pubkeys, required signers, required writables, or data)
 * strictly after recording the unmodified stock decode result.
 */
export function normalizeMessagePromotedPercolatorPrivileges(ix: Ix): Ix {
  if (ix.programId !== PERCOLATOR_PROGRAM_ID) return ix;
  const data = Buffer.from(ix.dataB64, 'base64');
  const op = data[0];
  const keys = ix.keys.map((k) => ({ ...k }));
  if (op === 5 && keys.length === 3 && keys[1]!.isWritable && keys[2]!.isSigner) {
    keys[1]!.isSigner = false;
    keys[2]!.isWritable = false;
  } else if ((op === 6 || op === 7) && keys.length === 7 && keys[1]!.isWritable && keys[2]!.isSigner) {
    keys[1]!.isSigner = false;
    keys[2]!.isWritable = false;
  } else if (op === 11 && keys.length === 6) {
    if (keys[2]!.isWritable) keys[2]!.isSigner = false;
    if (keys[3]!.isSigner) keys[3]!.isWritable = false;
    if (keys[4]!.isWritable) keys[4]!.isSigner = false;
    if (keys[5]!.isSigner) keys[5]!.isWritable = false;
  } else if (op === 19 && keys.length === 3 && keys[0]!.isWritable && keys[1]!.isSigner) {
    keys[0]!.isSigner = false;
    keys[1]!.isWritable = false;
    if (keys[2]!.pubkey === keys[1]!.pubkey && keys[2]!.isWritable) {
      keys[2]!.isSigner = false;
    }
  } else if (op === 23 && keys.length >= 7 && keys[1]!.isWritable && keys[2]!.isSigner) {
    keys[1]!.isSigner = false;
    keys[2]!.isWritable = false;
  }
  return { programId: ix.programId, keys, dataB64: ix.dataB64 };
}

export function decodeVaultPayload(
  payload: Uint8Array,
  tables: readonly AddressLookupTableAccount[] = [],
  venueDecode?: (ix: Ix) => DecodedAction | null,
): DecodedBundle {
  const instructions = decompileStoredMessage(payload, { encoding: 'compact', lookupTables: tables });
  const stockRaw = decodeStoredMessage(payload, {
    encoding: 'compact',
    lookupTables: tables,
    context: defaultDecodeContext(),
    registry: createDecoderRegistry(),
  });
  const hadRawPercolatorUnknown = stockRaw.flags.some(
    (f) => f.code === 'UNKNOWN_PROGRAM' && f.evidence.programId === PERCOLATOR_PROGRAM_ID,
  );
  const effectiveInstructions = hadRawPercolatorUnknown
    ? instructions.map(normalizeMessagePromotedPercolatorPrivileges)
    : instructions;
  const effective = hadRawPercolatorUnknown
    ? decodeInstructions(effectiveInstructions, defaultDecodeContext(), createDecoderRegistry())
    : stockRaw;
  const out: DecodedBundle = {
    actions: effective.actions,
    flags: effective.flags,
    wording: toWording(effective.actions),
    ...(hadRawPercolatorUnknown
      ? { stockStoredFlags: stockRaw.flags, privilegeUnionNormalized: true }
      : { privilegeUnionNormalized: false }),
  };
  if (venueDecode) {
    const venueActions = effectiveInstructions.map((ix, idx) => venueDecode(ix) ?? effective.actions[idx]!);
    out.venueActions = venueActions;
    out.venueWording = toWording(venueActions);
  }
  return out;
}

function sameEndpoints(a: readonly string[], b: readonly string[]): boolean {
  const norm = (list: readonly string[]) => list.map((e) => e.replace(/\/+$/, '')).sort().join('\n');
  return norm(a) === norm(b);
}

/**
 * Full device-local signing-path checks before every vote or execute:
 *   1. Two-endpoint readVerified of [multisig, proposal, transaction]
 *   2. Local PDA derivation & account identity verification
 *   3. Lookup table two-endpoint readVerified + signingLookupTable validation
 *   4. Stored payload decode via @opensquadron/decode + wording table rendering
 *   5. Two-endpoint readClock agreement
 */
export async function runSigningChecks(
  rpc: SigningRpc,
  multisig: Address,
  index: U64,
  options: {
    commitment?: 'confirmed' | 'finalized';
    venueDecode?: (ix: Ix) => DecodedAction | null;
    allowUnknown?: boolean;
  } = {},
): Promise<SigningCheckResult> {
  const commitment = options.commitment ?? 'finalized';
  const i = BigInt(index);
  const propPda = proposalPda(multisig, i);
  const txPda = transactionPda(multisig, i);

  const result = await rpc.readVerified([multisig, propPda, txPda], { commitment });
  const rawEndpoints: [string, string] = [result.read.endpoints[0] ?? '', result.read.endpoints[1] ?? ''];
  if (!result.read.match) throw new Error('Signing check STOP: two-endpoint readVerified mismatch');
  if (!rawEndpoints[0] || !rawEndpoints[1] || rawEndpoints[0] === rawEndpoints[1]) {
    throw new Error('Signing check STOP: endpoints are not distinct');
  }
  const [mInfo, pInfo, tInfo] = result.accounts;
  if (!mInfo || !pInfo || !tInfo) {
    throw new Error('Signing check STOP: multisig, proposal, or transaction account missing');
  }
  if (mInfo.address !== multisig || pInfo.address !== propPda || tInfo.address !== txPda) {
    throw new Error('Signing check STOP: returned account addresses do not match requested PDAs');
  }

  const minContextSlot = Math.min(...result.read.accounts.map((a) => a.slot));
  const tBytes = fromBase64(tInfo.dataB64);
  const tx = decodeTransactionAccount(tBytes);
  if (tx.kind !== 'vault') throw new Error(`Signing check STOP: expected vault transaction, got ${tx.kind}`);
  if (tx.multisig !== multisig || tx.index !== i) {
    throw new Error('Signing check STOP: transaction account belongs to another proposal');
  }

  const snapshot = squadronSnapshot(mInfo, [], [tx.vaultIndex], []);
  const p = decodeSquadsAccount(pInfo, 'Proposal');
  if (p.multisig.toBase58() !== multisig || p.transactionIndex.toString() !== index) {
    throw new Error('Signing check STOP: proposal account belongs to another proposal');
  }
  const status = proposalStatus(p, snapshot, tx.kind);

  const lookups = tx.message.addressTableLookups.map((l) => l.accountKey);
  let tables: AddressLookupTableAccount[] = [];
  if (lookups.length > 0) {
    const t = await rpc.readVerified(lookups, { commitment, minContextSlot });
    if (!t.read.match) throw new Error('Signing check STOP: lookup-table readVerified mismatch');
    if (!sameEndpoints(t.read.endpoints, rawEndpoints)) {
      throw new Error('Signing check STOP: lookup tables read from different endpoint pair');
    }
    tables = lookups.map((address, k) => signingLookupTable(t.accounts[k], address));
  }

  const decoded = decodeVaultPayload(tx.payload, tables, options.venueDecode);
  if (decoded.actions.length === 0) throw new Error('Signing check STOP: decoded action list is empty');
  if (!options.allowUnknown && decoded.flags.some((f) => f.code === 'UNKNOWN_PROGRAM')) {
    throw new Error(`Signing check STOP: inner message decoded to UNKNOWN_PROGRAM (${JSON.stringify(decoded.flags)})`);
  }

  const clockRead = await rpc.readClock({ commitment, minContextSlot });
  if (!sameEndpoints(clockRead.read.endpoints, rawEndpoints)) {
    throw new Error('Signing check STOP: Clock read from different endpoint pair');
  }
  if (!clockRead.read.match || !clockRead.clock) {
    throw new Error('Signing check STOP: Clock disagreement between endpoints');
  }

  const cleanEndpoints: [string, string] = [
    rawEndpoints[0].replace(/\/+$/, ''),
    rawEndpoints[1].replace(/\/+$/, ''),
  ];
  const cleanClockEndpoints: [string, string] = [
    clockRead.read.endpoints[0]!.replace(/\/+$/, ''),
    clockRead.read.endpoints[1]!.replace(/\/+$/, ''),
  ];

  return {
    endpoints: cleanEndpoints,
    slot: Math.max(...result.read.accounts.map((a) => a.slot)),
    minContextSlot,
    multisig,
    index,
    proposalPda: propPda,
    transactionPda: txPda,
    vaultIndex: tx.vaultIndex,
    vault: vaultPda(multisig, tx.vaultIndex),
    ephemeralSigners: tx.ephemeralSigners,
    status: status.status,
    stale: status.stale,
    statusAt: status.statusAt,
    ...(status.executableAt !== undefined ? { executableAt: status.executableAt } : {}),
    threshold: status.threshold,
    timeLockSec: snapshot.timeLockSec,
    approved: p.approved.map((k) => k.toBase58()),
    rejected: p.rejected.map((k) => k.toBase58()),
    cancelled: p.cancelled.map((k) => k.toBase58()),
    lookupTables: {
      declared: lookups,
      validated: true,
      count: tables.length,
    },
    clock: {
      match: clockRead.read.match,
      endpoints: cleanClockEndpoints,
      slots: clockRead.read.slots,
      clock: clockRead.clock,
    },
    readVerified: {
      match: result.read.match,
      endpoints: cleanEndpoints,
      accounts: result.read.accounts,
    },
    decoded,
    payload: tx.payload,
    payloadHash: sha256Hex(tx.payload),
    transactionAccount: tBytes,
    transactionAccountHash: sha256Hex(tBytes),
  };
}

export function summarizeVerifyResult(result: TxCheckResult): VerifySummary {
  if (!result.ok) {
    return { ok: false, mode: 'txcheck-native', refusal: result.refusal };
  }
  const tx = result.tx;
  return {
    ok: true,
    mode: 'txcheck-native',
    action: tx.action,
    purpose: tx.purpose,
    size: tx.size,
    version: tx.version,
    feePayer: tx.feePayer,
    signers: tx.signers,
    squadsInstructions: tx.squads.map((s) => s.name),
    preludePrograms: tx.prelude.map((p) => p.programId),
    computeBudget: tx.computeBudget,
  };
}

/** Verifies a native PreparedTx strictly through @opensquadron/txcheck verifyPrepared. */
export function verifyNativePrepared(
  prepared: PreparedTx,
  signer: Address,
  intent: SignIntent,
  options: { transactionAccount?: Uint8Array } = {},
): { summary: VerifySummary; checkedBytes: Uint8Array } {
  const res = verifyPrepared(prepared, signer, intent, {
    ...(options.transactionAccount ? { transactionAccount: options.transactionAccount } : {}),
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  if (!res.ok) {
    throw new Error(`verifyPrepared refused ${intent.action}: ${res.refusal.code}: ${res.refusal.detail}`);
  }
  return { summary: summarizeVerifyResult(res), checkedBytes: res.tx.bytes };
}

/**
 * Fallback PreparedTx builder for bilateral vault_transaction_create + proposal_create,
 * invoked ONLY after @opensquadron/squads createProposal throws on external inner co-signer.
 * Uses only @opensquadron/txcheck discriminators, PDA derivations, and compact vault message encoding.
 */
export async function buildBilateralCreateFallback(
  rpc: SigningRpc,
  input: {
    multisig: Address;
    creator: Address;
    plan: InnerPlan;
    index: U64;
    vault: Address;
    maxPriorityFeeLamports?: bigint;
  },
): Promise<{ prepared: PreparedTx; vaultMessage: Uint8Array }> {
  const maxFee = input.maxPriorityFeeLamports ?? CAPS.maxPriorityFeeLamports;
  const idx = BigInt(input.index);
  const txPda = transactionPda(input.multisig, idx);
  const propPda = proposalPda(input.multisig, idx);
  const vaultMessage = compileVaultMessage(input.plan, input.vault);

  const createData = Buffer.concat([
    Buffer.from(SQUADS_DISCRIMINATORS.vault_transaction_create, 'hex'),
    Buffer.from([input.plan.vaultIndex, input.plan.ephemeralSigners]),
    u32Le(vaultMessage.length),
    Buffer.from(vaultMessage),
    Buffer.from([0]), // memo: None
  ]);
  const createIx = new TransactionInstruction({
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(input.multisig), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(txPda), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(input.creator), isSigner: true, isWritable: false },
      { pubkey: new PublicKey(input.creator), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
    data: createData,
  });

  const propData = Buffer.concat([
    Buffer.from(SQUADS_DISCRIMINATORS.proposal_create, 'hex'),
    u64Le(idx),
    Buffer.from([0]), // draft: false
  ]);
  const propIx = new TransactionInstruction({
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(input.multisig), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(propPda), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(input.creator), isSigner: true, isWritable: false },
      { pubkey: new PublicKey(input.creator), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(SYSTEM_PROGRAM_ID), isSigner: false, isWritable: false },
    ],
    data: propData,
  });

  const prepared = await prepareOuterTx(
    rpc,
    {
      purpose: 'proposal.create',
      multisig: input.multisig,
      transactionIndex: input.index,
      feePayer: input.creator,
      squadsInstructions: ['vault_transaction_create', 'proposal_create'],
      preludePrograms: [],
    },
    [createIx, propIx],
    { floorUnits: 100_000, heapBytes: 0, maxPriorityFeeLamports: maxFee },
  );
  return { prepared, vaultMessage };
}

/**
 * Fallback PreparedTx builder for vault_transaction_execute when remainingAccounts contains
 * the outer signer (bilateral Percolator counterparty owner OR 1-of-1 vault self-recipient sweep),
 * invoked ONLY after @opensquadron/squads execute() throws 'Remaining accounts cannot contain an outer signer'.
 */
export async function buildOuterCoSignerExecuteFallback(
  rpc: SigningRpc,
  input: {
    multisig: Address;
    index: U64;
    member: Address;
    transactionAccountBytes: Uint8Array;
    prelude?: OuterPrelude;
    maxPriorityFeeLamports?: bigint;
  },
): Promise<PreparedTx> {
  const maxFee = input.maxPriorityFeeLamports ?? CAPS.maxPriorityFeeLamports;
  const idx = BigInt(input.index);
  const decoded = decodeTransactionAccount(input.transactionAccountBytes);
  if (decoded.kind !== 'vault') throw new Error('Expected vault transaction account');
  if (decoded.multisig !== input.multisig || decoded.index !== idx) {
    throw new Error('Transaction account identity mismatch');
  }
  if (decoded.message.addressTableLookups.length > 0) {
    throw new Error('Fallback execute does not support lookup tables');
  }

  const txPda = transactionPda(input.multisig, idx);
  const propPda = proposalPda(input.multisig, idx);
  const vault = vaultPda(input.multisig, decoded.vaultIndex);
  const ephemerals = new Set<Address>();
  for (let e = 0; e < decoded.ephemeralSigners; e++) {
    ephemerals.add(ephemeralSignerPda(txPda, e));
  }

  const msg = decoded.message;
  const remaining = msg.accountKeys.map((key, accountIndex) => {
    const isSigner = accountIndex < msg.numSigners && key !== vault && !ephemerals.has(key);
    const isWritable =
      accountIndex < msg.numWritableSigners ||
      (accountIndex >= msg.numSigners && accountIndex < msg.numSigners + msg.numWritableNonSigners);
    return { pubkey: new PublicKey(key), isSigner, isWritable };
  });

  const executeIx = new TransactionInstruction({
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(input.multisig), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(propPda), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(txPda), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(input.member), isSigner: true, isWritable: false },
      ...remaining,
    ],
    data: Buffer.from(SQUADS_DISCRIMINATORS.vault_transaction_execute, 'hex'),
  });

  const preludeIxs = (input.prelude?.instructions ?? []).map(toSdkInstruction);
  for (const ix of preludeIxs) {
    const pid = ix.programId.toBase58();
    if (!PRELUDE_PROGRAMS.includes(pid)) {
      throw new Error(`Unauthorized prelude program ${pid}`);
    }
    if (ix.keys.some((k) => k.isSigner || k.pubkey.toBase58() === input.member)) {
      throw new Error('Prelude instruction cannot touch a signer or the executing member');
    }
  }
  const preludePrograms = [...new Set(preludeIxs.map((ix) => ix.programId.toBase58()))];
  const floorUnits = Math.max(300_000, input.prelude?.computeUnitLimit ?? 0);
  const heapBytes = input.prelude?.heapBytes ?? 0;

  return prepareOuterTx(
    rpc,
    {
      purpose: 'proposal.execute',
      multisig: input.multisig,
      transactionIndex: input.index,
      feePayer: input.member,
      squadsInstructions: ['vault_transaction_execute'],
      preludePrograms,
    },
    [...preludeIxs, executeIx],
    { floorUnits, heapBytes, maxPriorityFeeLamports: maxFee },
  );
}

async function prepareOuterTx(
  rpc: SigningRpc,
  meta: Pick<PreparedTx, 'purpose' | 'multisig' | 'transactionIndex' | 'feePayer' | 'squadsInstructions' | 'preludePrograms'>,
  instructions: TransactionInstruction[],
  options: { floorUnits: number; heapBytes: number; maxPriorityFeeLamports: bigint },
): Promise<PreparedTx> {
  const block = await rpc.getLatestBlockhash();
  let suggested = BigInt(PRIORITY_FEE_BOUNDS.floorMicroLamports ?? '10000');
  if (rpc.getPriorityFee) {
    const writable = [
      ...new Set([
        meta.feePayer,
        ...instructions.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58())),
      ]),
    ];
    const reading = await rpc.getPriorityFee(writable.slice(0, 128), 75, PRIORITY_FEE_BOUNDS);
    suggested = clampPriorityFee(BigInt(reading.value), PRIORITY_FEE_BOUNDS);
  }
  const priceFor = (units: number): bigint => {
    const capMicro = (options.maxPriorityFeeLamports * 1_000_000n) / BigInt(units);
    return suggested < capMicro ? suggested : capMicro;
  };
  const compile = (units: number) =>
    new TransactionMessage({
      payerKey: new PublicKey(meta.feePayer),
      recentBlockhash: block.blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priceFor(units) }),
        ...(options.heapBytes > 0 ? [ComputeBudgetProgram.requestHeapFrame({ bytes: options.heapBytes })] : []),
        ...instructions,
      ],
    }).compileToV0Message();

  const probe = new VersionedTransaction(compile(1_400_000));
  const probeBytes = probe.serialize();
  if (probeBytes.length > PACKET_DATA_SIZE) {
    throw new Error(`Fallback transaction exceeds ${PACKET_DATA_SIZE}-byte limit (${probeBytes.length} bytes)`);
  }
  const sim = await rpc.simulate(toBase64(probeBytes), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: 'confirmed',
  });
  if (sim.err !== null) {
    throw new Error(`Fallback simulation failed: ${sim.err} logs=${JSON.stringify(sim.logs.slice(-6))}`);
  }
  const used = sim.unitsConsumed ?? options.floorUnits;
  const units = Math.min(1_400_000, Math.max(Math.ceil(used * 1.2), options.floorUnits));
  const msg = compile(units);
  const tx = new VersionedTransaction(msg);
  const wire = tx.serialize();
  if (wire.length > PACKET_DATA_SIZE) {
    throw new Error(`Prepared transaction exceeds ${PACKET_DATA_SIZE}-byte limit (${wire.length} bytes)`);
  }
  const requiredSigners = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58());
  return {
    ...meta,
    txB64: toBase64(wire),
    requiredSigners,
    computeUnitLimit: units,
    ...(options.heapBytes > 0 ? { heapBytes: options.heapBytes } : {}),
    lastValidBlockHeight: block.lastValidBlockHeight,
  };
}

/**
 * Runs stock @opensquadron/txcheck verifyPrepared first (expecting the documented refusal for an
 * explicit outer co-signer), then verifies every other txcheck invariant so the fallback bytes are
 * audited with the same strictness before signing.
 */
export function verifyWithAllowedCoSigner(
  prepared: PreparedTx,
  connectedKey: Address,
  intent: SignIntent,
  allowedCoSigner: Address,
  options: { transactionAccount?: Uint8Array } = {},
): { summary: VerifySummary; checkedBytes: Uint8Array } {
  const native = verifyPrepared(prepared, connectedKey, intent, {
    ...(options.transactionAccount ? { transactionAccount: options.transactionAccount } : {}),
    maxPriorityFeeLamports: CAPS.maxPriorityFeeLamports,
  });
  if (native.ok) {
    return { summary: summarizeVerifyResult(native), checkedBytes: native.tx.bytes };
  }

  const expectedCode =
    intent.action === 'vault.create' || intent.action === 'vault.createAndApprove'
      ? 'innerSignerNotVault'
      : 'signerInRemainingAccounts';
  if (native.refusal.code !== expectedCode) {
    throw new Error(
      `verifyPrepared refused ${intent.action} with unexpected code ${native.refusal.code} (expected ${expectedCode}): ${native.refusal.detail}`,
    );
  }

  // 1. Canonical wire decode & packet limit check via @opensquadron/txcheck decodePreparedTx
  const decodedTx = decodePreparedTx(prepared);
  if (!decodedTx.ok) {
    throw new Error(`Fallback canonical decode failed: ${decodedTx.refusal.code}: ${decodedTx.refusal.detail}`);
  }
  const parsed = decodedTx.tx;
  const m = parsed.message;

  // 2. Fee payer & signers
  const feePayer = m.staticKeys[0]!;
  if (feePayer !== connectedKey || prepared.feePayer !== connectedKey) {
    throw new Error(`Fallback fee payer mismatch: ${feePayer}`);
  }
  const numSigners = m.header.numRequiredSignatures;
  const signers = m.staticKeys.slice(0, numSigners);
  if (signers.length !== 1 || signers[0] !== connectedKey) {
    throw new Error(`Fallback unexpected signers: ${signers.join(', ')}`);
  }
  if (parsed.signatures[0]!.some((b) => b !== 0)) {
    throw new Error('Fallback fee payer signature slot is already populated');
  }

  // 3. Instruction allow-list, order, PDAs, payload hash, inner signers, remaining accounts, priority fee
  const idx = BigInt(intent.transactionIndex!);
  const expectedTxPda = transactionPda(intent.multisig, idx);
  const expectedPropPda = proposalPda(intent.multisig, idx);
  const expectedVault = vaultPda(intent.multisig, intent.vaultIndex!);

  const squadsFound: string[] = [];
  const preludeFound: Address[] = [];
  let unitLimit: number | undefined;
  let unitPrice = 0n;
  let heapBytes: number | undefined;
  let seenExecute = false;

  for (let i = 0; i < m.instructions.length; i++) {
    const ix = m.instructions[i]!;
    const programId = m.staticKeys[ix.programIdIndex]!;
    if (programId === COMPUTE_BUDGET_PROGRAM_ID) {
      const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
      const tag = ix.data[0];
      if (tag === 1 && ix.data.length === 5) heapBytes = view.getUint32(1, true);
      else if (tag === 2 && ix.data.length === 5) unitLimit = view.getUint32(1, true);
      else if (tag === 3 && ix.data.length === 9) unitPrice = view.getBigUint64(1, true);
      else throw new Error(`Unsupported compute budget tag ${String(tag)}`);
    } else if (programId === SQUADS_PROGRAM_ID) {
      const name = squadsInstructionName(ix.data);
      if (!name) throw new Error('Unknown Squads instruction in fallback tx');
      squadsFound.push(name);
      if (name === 'vault_transaction_create') {
        const ms = m.staticKeys[ix.accountIndexes[0]!];
        const tx = m.staticKeys[ix.accountIndexes[1]!];
        const creator = m.staticKeys[ix.accountIndexes[2]!];
        const payer = m.staticKeys[ix.accountIndexes[3]!];
        const sys = m.staticKeys[ix.accountIndexes[4]!];
        if (ms !== intent.multisig || tx !== expectedTxPda || creator !== connectedKey || payer !== connectedKey || sys !== SYSTEM_PROGRAM_ID) {
          throw new Error('Fallback vault_transaction_create PDA/account mismatch');
        }
        const vIdx = ix.data[8]!;
        const ephCount = ix.data[9]!;
        const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
        const msgLen = view.getUint32(10, true);
        const msgBytes = ix.data.subarray(14, 14 + msgLen);
        if (vIdx !== intent.vaultIndex) throw new Error(`Vault index mismatch ${vIdx}`);
        if (sha256Hex(msgBytes) !== intent.payloadHash) throw new Error('Fallback vault message hash mismatch');
        const inner = decodeVaultMessage(msgBytes, i);
        const allowed = new Set<Address>([expectedVault, allowedCoSigner]);
        for (let e = 0; e < ephCount; e++) allowed.add(ephemeralSignerPda(expectedTxPda, e));
        for (const s of inner.accountKeys.slice(0, inner.numSigners)) {
          if (!allowed.has(s)) throw new Error(`Fallback unauthorized inner signer ${s}`);
        }
      } else if (name === 'proposal_create') {
        const ms = m.staticKeys[ix.accountIndexes[0]!];
        const prop = m.staticKeys[ix.accountIndexes[1]!];
        const creator = m.staticKeys[ix.accountIndexes[2]!];
        const payer = m.staticKeys[ix.accountIndexes[3]!];
        const sys = m.staticKeys[ix.accountIndexes[4]!];
        if (ms !== intent.multisig || prop !== expectedPropPda || creator !== connectedKey || payer !== connectedKey || sys !== SYSTEM_PROGRAM_ID) {
          throw new Error('Fallback proposal_create PDA/account mismatch');
        }
      } else if (name === 'vault_transaction_execute') {
        seenExecute = true;
        if (!options.transactionAccount) throw new Error('Fallback execute requires transactionAccount');
        const acct = decodeTransactionAccount(options.transactionAccount);
        if (acct.kind !== 'vault' || acct.multisig !== intent.multisig || acct.index !== idx || sha256Hex(acct.payload) !== intent.payloadHash) {
          throw new Error('Fallback execute transactionAccount mismatch');
        }
        const ms = m.staticKeys[ix.accountIndexes[0]!];
        const prop = m.staticKeys[ix.accountIndexes[1]!];
        const tx = m.staticKeys[ix.accountIndexes[2]!];
        const member = m.staticKeys[ix.accountIndexes[3]!];
        if (ms !== intent.multisig || prop !== expectedPropPda || tx !== expectedTxPda || member !== connectedKey) {
          throw new Error('Fallback vault_transaction_execute PDA/account mismatch');
        }
        for (const a of ix.accountIndexes.slice(4)) {
          if (a < numSigners) {
            const key = m.staticKeys[a]!;
            if (key !== allowedCoSigner) {
              throw new Error(`Fallback unauthorized signer in remainingAccounts: ${key}`);
            }
          }
        }
      } else {
        throw new Error(`Unexpected Squads instruction ${name} in fallback tx`);
      }
    } else if (PRELUDE_PROGRAMS.includes(programId)) {
      if (intent.action !== 'execute' || seenExecute) {
        throw new Error(`Prelude program ${programId} not permitted at index ${i}`);
      }
      for (const a of ix.accountIndexes) {
        if (a < numSigners) throw new Error(`Prelude touches signer ${m.staticKeys[a]}`);
      }
      preludeFound.push(programId);
    } else {
      throw new Error(`Disallowed program ${programId} in fallback tx`);
    }
  }

  const expectedSquads =
    intent.action === 'vault.create' ? ['vault_transaction_create', 'proposal_create'] : ['vault_transaction_execute'];
  if (JSON.stringify(squadsFound) !== JSON.stringify(expectedSquads)) {
    throw new Error(`Fallback Squads sequence mismatch: got ${JSON.stringify(squadsFound)}`);
  }
  if (unitLimit === undefined || unitLimit !== prepared.computeUnitLimit) {
    throw new Error(`Fallback computeUnitLimit mismatch: ${String(unitLimit)} vs ${prepared.computeUnitLimit}`);
  }
  if ((heapBytes ?? 0) !== (prepared.heapBytes ?? 0)) {
    throw new Error(`Fallback heapBytes mismatch: ${String(heapBytes)} vs ${String(prepared.heapBytes)}`);
  }
  const priorityFeeLamports = (unitPrice * BigInt(unitLimit) + 999_999n) / 1_000_000n;
  if (priorityFeeLamports > CAPS.maxPriorityFeeLamports) {
    throw new Error(`Fallback priority fee ${priorityFeeLamports} exceeds cap ${CAPS.maxPriorityFeeLamports}`);
  }

  return {
    checkedBytes: parsed.bytes,
    summary: {
      ok: true,
      mode: 'txcheck-refused-then-audited-fallback',
      action: intent.action,
      purpose: prepared.purpose,
      size: parsed.bytes.length,
      version: m.version,
      feePayer,
      signers,
      squadsInstructions: squadsFound,
      preludePrograms: [...new Set(preludeFound)],
      computeBudget: {
        unitLimit,
        unitPriceMicroLamports: unitPrice.toString(),
        ...(heapBytes !== undefined ? { heapBytes } : {}),
        priorityFeeLamports: priorityFeeLamports.toString(),
      },
      refusal: native.refusal,
      allowedCoSigner,
      fallbackChecks: {
        canonicalWireDecode: true,
        sizeWithinPacketLimit: parsed.bytes.length <= PACKET_DATA_SIZE,
        feePayerMatches: true,
        singleOuterSigner: true,
        pdasVerified: true,
        payloadHashMatches: true,
        preludeVerified: true,
        priorityFeeWithinCap: true,
      },
    },
  };
}

function u32Le(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value, 0);
  return b;
}

function u64Le(value: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(value, 0);
  return b;
}

function messageSliceOfWire(wire: Uint8Array): Uint8Array {
  let count = 0;
  let shift = 0;
  let i = 0;
  for (;;) {
    const b = wire[i++];
    if (b === undefined) throw new Error('Empty serialized transaction');
    count |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return wire.subarray(i + 64 * count);
}

/** Signs the verified bytes and asserts that the serialized message bytes are untouched. */
export function signCheckedBytes(
  checkedBytes: Uint8Array,
  signers: Keypair | Keypair[],
): { signedBytes: Uint8Array; signedB64: string; signature: string } {
  const list = Array.isArray(signers) ? signers : [signers];
  const tx = VersionedTransaction.deserialize(checkedBytes);
  tx.sign(list);
  const signedBytes = tx.serialize();
  const a = messageSliceOfWire(checkedBytes);
  const b = messageSliceOfWire(signedBytes);
  if (a.length !== b.length || a.some((x, idx) => x !== b[idx])) {
    throw new Error('Signed transaction message differs from verified bytes');
  }
  const sig0 = tx.signatures[0];
  if (!sig0 || sig0.length !== 64 || !sig0.some((x) => x !== 0)) {
    throw new Error('Fee payer signature missing after signing');
  }
  return {
    signedBytes,
    signedB64: toBase64(signedBytes),
    signature: encodeBase58(sig0),
  };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  let out = '';
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)]! + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out || '1';
}

export function maxInvokeDepthFromLogs(logs: readonly string[] | null | undefined): number {
  let maxDepth = 0;
  for (const line of logs ?? []) {
    const m = /Program \S+ invoke \[(\d+)\]/.exec(line);
    if (m) {
      const d = Number(m[1]);
      if (d > maxDepth) maxDepth = d;
    }
  }
  return maxDepth;
}

export interface RawTxResponse {
  slot: number;
  blockTime: number | null;
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: Array<{ accountIndex: number; uiTokenAmount?: { amount?: string } }>;
    postTokenBalances?: Array<{ accountIndex: number; uiTokenAmount?: { amount?: string } }>;
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
  };
  transaction: {
    signatures: string[];
    message: {
      accountKeys: Array<string | { pubkey: string }>;
      instructions: Array<{ programIdIndex: number; accounts: number[]; data: string }>;
    };
  };
}

export function extractRigTxDelta(tx: RawTxResponse, rigAddress: Address, rigUsdcAtaAddress: Address) {
  const keys = [
    ...tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey)),
    ...(tx.meta.loadedAddresses?.writable ?? []),
    ...(tx.meta.loadedAddresses?.readonly ?? []),
  ];
  const rigIdx = keys.indexOf(rigAddress);
  if (rigIdx < 0) throw new Error(`Rig address ${rigAddress} missing in transaction accountKeys`);
  const preLamports = BigInt(tx.meta.preBalances[rigIdx]!);
  const postLamports = BigInt(tx.meta.postBalances[rigIdx]!);
  const lamportsOutflow = preLamports - postLamports;

  const ataIdx = keys.indexOf(rigUsdcAtaAddress);
  let usdcOutflow = 0n;
  if (ataIdx >= 0) {
    const preEntry = (tx.meta.preTokenBalances ?? []).find((b) => b.accountIndex === ataIdx);
    const postEntry = (tx.meta.postTokenBalances ?? []).find((b) => b.accountIndex === ataIdx);
    if (preEntry || postEntry) {
      const preUsdc = BigInt(preEntry?.uiTokenAmount?.amount ?? '0');
      const postUsdc = BigInt(postEntry?.uiTokenAmount?.amount ?? '0');
      usdcOutflow = preUsdc - postUsdc;
    }
  }
  return {
    lamportsOutflow,
    usdcOutflow,
    feeLamports: BigInt(tx.meta.fee),
    computeUnits: tx.meta.computeUnitsConsumed ?? null,
    maxInvokeDepth: maxInvokeDepthFromLogs(tx.meta.logMessages),
    accountCount: keys.length,
  };
}

export function annotateTx(
  signature: string,
  programId: Address,
  signer: Address,
  expectedError: null | string | Record<string, unknown> = null,
): AnnotatedSignature {
  return { signature, programId, signer, expectedError };
}

export function computePriorityFeeMicroLamports(cuLimit: number, targetLamports: bigint = 6_000n): {
  microLamports: bigint;
  priorityFeeLamports: bigint;
} {
  if (!Number.isInteger(cuLimit) || cuLimit <= 0) throw new RangeError('cuLimit must be positive');
  const capped = targetLamports > CAPS.maxPriorityFeeLamports ? CAPS.maxPriorityFeeLamports : targetLamports;
  const microLamports = (capped * 1_000_000n) / BigInt(cuLimit);
  const actualLamports = ceilDiv(BigInt(cuLimit) * microLamports, 1_000_000n);
  if (actualLamports > CAPS.maxPriorityFeeLamports) {
    throw new Error(`Computed priority fee ${actualLamports} exceeds cap ${CAPS.maxPriorityFeeLamports}`);
  }
  return { microLamports, priorityFeeLamports: actualLamports };
}

export {
  PERCOLATOR_ADAPTER_ID,
  PERCOLATOR_AMM_CTX,
  PERCOLATOR_DEPLOY_SLOTS,
  PERCOLATOR_DEX,
  PERCOLATOR_FEEDS,
  PERCOLATOR_LP,
  PERCOLATOR_MARKETS,
  PERCOLATOR_MATCHER_ID,
  PERCOLATOR_PROGRAM_ID,
  PERCOLATOR_USDC,
  SQUADS_PROGRAM_ID,
};
