// Pure Percolator Round-4 + Squads v4 gate helpers for G-P1 (no network I/O, no secrets).
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

export const ENDPOINTS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
]);

export const SYSTEM_PROGRAM = new PublicKey('11111111111111111111111111111111');
export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const BPF_LOADER_UPGRADEABLE = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const PYTH_RECEIVER = new PublicKey('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
export const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const SQUADS_PROGRAM = new PublicKey('SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf');

// Round 4 pins (percolator-cli lean-mainnet-r4.json, commit e3e534d).
export const PERC = Object.freeze({
  core: new PublicKey('EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB'),
  matcher: new PublicKey('D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7'),
  adapter: new PublicKey('BTJX41YamU8Y74FCcUGMGbjxwamrc2artBUvViF9Tyoz'),
  dex: new PublicKey('6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn'),
  btcMarket: new PublicKey('4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp'),
  ethMarket: new PublicKey('74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16'),
  btcFeed: new PublicKey('GJ2bfPSgXcEBWMfuFXicboWqWf75Xy4dESX36ojBciNV'),
  ethFeed: new PublicKey('6YhCw6hZwkQQ22MtYeXn7zLwGRKqM1AUCTLkSiMpuuA9'),
  ammCtx: new PublicKey('WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD'),
  lpPortfolio: new PublicKey('FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ'),
  dexVault: PublicKey.findProgramAddressSync(
    [Buffer.from('dvlt'), new PublicKey('6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn').toBuffer()],
    new PublicKey('EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB'),
  )[0],
  deploySlots: Object.freeze({
    core: 476408265n,
    matcher: 476695324n,
    adapter: 476408292n,
  }),
  round: Object.freeze({
    round: 4,
    commit: 'e3e534d',
  }),
});

// Rig public addresses from proof/rig.json (F-06b) and proof/rig-keys.json (F-06a).
export const RIG_DEFAULTS = Object.freeze({
  rig: new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY'),
  rigUsdcAta: getAssociatedTokenAddressSync(
    USDC_MINT,
    new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY'),
  ),
  r1Multisig: new PublicKey('3Mxmq5L2bCnc5vfCSiBXVjZGUpsGHVnKvg7Twm5eGDXi'),
  r1Vault: new PublicKey('72FqnTFSA5UvLihFqcDaKaPvYbrfhraMq3ngi6zahf8J'),
  r1UsdcAta: new PublicKey('FPy8V16BuTt1AQBny54aFg1JTDZbeBs7BEnkZhxWTKwS'),
});

// Hard spending & fee caps for G-P1.
export const CAPS = Object.freeze({
  lamports: 40_000_000n, // 0.04 SOL net outflow cap from rig key
  usdc: 4_000_000n, // 4.00 USDC net outflow cap from rig key
  priorityFeeLamports: 20_000n, // at most 20,000 lamports per tx
  vaultDepositUsdc: 3_000_000n, // 3.00 USDC in R1 vault portfolio
  vaultReturnToleranceUsdc: 50_000n, // 0.05 USDC tolerance on return
  tradeQty: 100n, // 0.0001 BTC
  portfolioSpace: 976,
});

export const ADL_ONE = 1_000_000_000n;
export const RAMP_FRONT_COOLDOWN = 150n;
export const SIDE_LONG = 1;
export const SIDE_SHORT = 2;
export const TRADE_MODE_OPEN = 0;
export const TRADE_MODE_CLOSE = 1;
export const TRADE_MODE_NETTED = 4;

const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const percIx = (keys, data) => new TransactionInstruction({ programId: PERC.core, keys, data });
const u64Ix = (op, value) => {
  const b = Buffer.alloc(9);
  b[0] = op;
  b.writeBigUInt64LE(BigInt(value), 1);
  return b;
};

export function initPortfolioIx(portfolio, owner) {
  return percIx([w(PERC.dex), w(portfolio), r(owner, true)], Buffer.from([5]));
}

export function depositCollateralIx(portfolio, depositor, sourceUsdcAta, amountRaw) {
  return percIx(
    [w(PERC.dex), w(portfolio), r(depositor, true), w(sourceUsdcAta), r(USDC_MINT), w(PERC.dexVault), r(TOKEN_PROGRAM)],
    u64Ix(6, amountRaw),
  );
}

export function withdrawCollateralIx(portfolio, owner, destUsdcAta, amountRaw, trailingMarkets = []) {
  return percIx(
    [
      w(PERC.dex),
      w(portfolio),
      r(owner, true),
      w(destUsdcAta),
      r(USDC_MINT),
      w(PERC.dexVault),
      r(TOKEN_PROGRAM),
      ...trailingMarkets.map((m) => r(m)),
    ],
    u64Ix(7, amountRaw),
  );
}

export function refreshLegIx(market, portfolio) {
  return percIx([w(PERC.dex), w(market), w(portfolio)], Buffer.from([10, 0]));
}

export function closeAccountIx(portfolio, owner, destination) {
  return percIx([w(portfolio), r(owner, true), w(destination)], Buffer.from([19]));
}

// Op 11: bilateral Trade [dex w, market w, pflL w, ownerL s, pflS w, ownerS s]
export function bilateralTradeIx({
  market,
  longPortfolio,
  longOwner,
  shortPortfolio,
  shortOwner,
  mode,
  qty,
  execPrice = 0n,
  longSigns = true,
  shortSigns = true,
}) {
  const data = Buffer.alloc(18);
  data[0] = 11;
  data[1] = mode;
  data.writeBigUInt64LE(BigInt(qty), 2);
  data.writeBigUInt64LE(BigInt(execPrice), 10);
  return percIx(
    [
      w(PERC.dex),
      w(market),
      w(longPortfolio),
      r(longOwner, longSigns),
      w(shortPortfolio),
      r(shortOwner, shortSigns),
    ],
    data,
  );
}

// Op 23: TradeWithMatcher (used only if live market state allows AMM close).
export function tradeWithMatcherIx(portfolio, taker, legs, extras) {
  const data = Buffer.alloc(2 + 18 * legs.length);
  data[0] = 23;
  data[1] = legs.length;
  legs.forEach((leg, i) => {
    const o = 2 + 18 * i;
    data[o] = leg.mode;
    data[o + 1] = leg.takerIsLong ? 1 : 0;
    data.writeBigUInt64LE(BigInt(leg.maxQty), o + 2);
    data.writeBigUInt64LE(BigInt(leg.limitPrice), o + 10);
  });
  return percIx(
    [
      w(PERC.dex),
      w(portfolio),
      r(taker, true),
      w(PERC.lpPortfolio),
      r(PERC.matcher),
      w(PERC.ammCtx),
      ...legs.map((l) => w(l.market)),
      ...extras.map((e) => r(e)),
    ],
    data,
  );
}

// Binary account decoders matching percolator-lean Layout.lean (MktOff / PflOff / LegOff / AmmOff).
export function parseMarket(buf) {
  if (!buf || buf.length < 304) throw new Error('Invalid Percolator market account data');
  const u = (o) => buf.readBigUInt64LE(o);
  return {
    magic: buf.readUInt32LE(0),
    status: buf[4],
    deficitMode: buf[5],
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

export function parsePortfolio(buf) {
  if (!buf || buf.length !== CAPS.portfolioSpace) {
    throw new Error(`Invalid Percolator portfolio data length: ${buf?.length ?? 0}`);
  }
  const legs = [];
  for (let i = 0; i < 8; i++) {
    const o = 144 + 104 * i;
    if (o + 104 > buf.length) break;
    if (buf[o] === 0) continue;
    legs.push({
      slot: i,
      side: buf[o + 1],
      marketId: buf.readBigUInt64LE(o + 8),
      market: new PublicKey(buf.subarray(o + 16, o + 48)).toBase58(),
      rawBasis: buf.readBigUInt64LE(o + 48),
      posPnl: buf.readBigInt64LE(o + 64),
      lockedMm: buf.readBigUInt64LE(o + 96),
    });
  }
  return {
    magic: buf.readUInt32LE(0),
    legCount: buf[4],
    totalLockedMm: buf.readBigUInt64LE(16),
    dex: new PublicKey(buf.subarray(24, 56)).toBase58(),
    owner: new PublicKey(buf.subarray(56, 88)).toBase58(),
    capital: buf.readBigUInt64LE(88),
    matcherCtx: new PublicKey(buf.subarray(112, 144)).toBase58(),
    legs,
  };
}

export function parseAmmCtx(buf) {
  if (!buf || buf.length < 208) throw new Error('Invalid Percolator AMM ctx data');
  return {
    magic: buf.readUInt32LE(0),
    paused: buf[200],
    marketCount: buf[201],
  };
}

export function parsePythFeed(buf) {
  if (!buf || buf.length < 133) throw new Error('Invalid Pyth PriceUpdateV2 data');
  return {
    discriminatorHex: buf.subarray(0, 8).toString('hex'),
    verificationLevel: buf[40],
    publishTime: buf.readBigInt64LE(93),
  };
}

export function parseTokenAccount(buf) {
  if (!buf || buf.length !== 165) throw new Error('Invalid SPL Token account data');
  return {
    mint: new PublicKey(buf.subarray(0, 32)).toBase58(),
    owner: new PublicKey(buf.subarray(32, 64)).toBase58(),
    amount: buf.readBigUInt64LE(64),
    state: buf[108],
  };
}

export function parseMultisig(buf) {
  if (!buf || buf.length < 100) throw new Error('Invalid Squads Multisig account data');
  const createKey = new PublicKey(buf.subarray(8, 40)).toBase58();
  const configAuthority = new PublicKey(buf.subarray(40, 72)).toBase58();
  const threshold = buf.readUInt16LE(72);
  const timeLock = buf.readUInt32LE(74);
  const transactionIndex = buf.readBigUInt64LE(78);
  const staleTransactionIndex = buf.readBigUInt64LE(86);
  const hasRentCollector = buf[94] === 1;
  const rentCollector = hasRentCollector ? new PublicKey(buf.subarray(95, 127)).toBase58() : null;
  const bumpOffset = hasRentCollector ? 127 : 95;
  const bump = buf[bumpOffset];
  const memberCount = buf.readUInt32LE(bumpOffset + 1);
  const members = [];
  let offset = bumpOffset + 5;
  for (let i = 0; i < memberCount; i++) {
    const key = new PublicKey(buf.subarray(offset, offset + 32)).toBase58();
    const mask = buf[offset + 32];
    members.push({ key, mask });
    offset += 33;
  }
  return {
    createKey,
    configAuthority,
    threshold,
    timeLock,
    transactionIndex,
    staleTransactionIndex,
    rentCollector,
    bump,
    members,
  };
}

export function formatRaw6(value) {
  const v = BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 1_000_000n;
  const frac = String(abs % 1_000_000n).padStart(6, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export function formatMarketSummary(market, slot, lpPortfolio, ammPaused) {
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
    marketId: String(market.marketId),
    markPrice: String(market.markPrice),
    markPriceUsd: formatRaw6(market.markPrice),
    lastOracleSlot: String(market.lastOracleSlot),
    oracleAgeSlots: String(oracleAgeSlots),
    maxStaleness: String(market.maxStaleness),
    rampSlot: String(market.rampSlot),
    imBps: String(market.imBps),
    mmBps: String(market.mmBps),
    tradeFeeBps: String(market.tradeFeeBps),
    oiLong: String(market.oiLong),
    oiShort: String(market.oiShort),
    rawBasisLong: String(market.rawBasisLong),
    rawBasisShort: String(market.rawBasisShort),
    adlLong: String(market.adlLong),
    adlShort: String(market.adlShort),
    ramping,
    ammSide: lpSide === SIDE_LONG ? 'long' : lpSide === SIDE_SHORT ? 'short' : 'flat',
    ammInventoryRaw: String(signedInv),
    ammInventory: formatRaw6(signedInv),
    closeOfShortAllowed,
  };
}

export const ceilDiv = (a, b) => (a + b - 1n) / b;

// Mirrors percolator-lean Program.lean:1667-1680 legCloseCapU64.
export function legCloseCap(market, portfolio, marketAddress, side) {
  const leg = portfolio.legs.find((l) => l.market === marketAddress && l.side === side);
  if (!leg || leg.rawBasis === 0n) return 0n;
  const oi = side === SIDE_LONG ? market.oiLong : market.oiShort;
  const raw = side === SIDE_LONG ? market.rawBasisLong : market.rawBasisShort;
  if (oi === 0n || raw === 0n) return 0n;
  if (oi === raw) return leg.rawBasis < oi ? leg.rawBasis : oi;
  const q = ceilDiv(leg.rawBasis * oi, raw);
  return q < oi ? q : oi;
}

// Choose counterparty deposit so total peak USDC (vault 3 USDC + cpDeposit) stays <= 4 USDC cap
// while keeping comfortable initial margin + fee + price-move headroom.
export function computeBilateralCounterpartyDeposit(market, qty = CAPS.tradeQty) {
  const notionalMicro = ceilDiv(qty * market.markPrice, 1_000_000n);
  const imMicro = ceilDiv(notionalMicro * market.imBps, 10_000n);
  const feeMicro = ceilDiv(notionalMicro * market.tradeFeeBps, 10_000n);
  const minRequired = imMicro + feeMicro;
  const maxAllowedByCap = CAPS.usdc - CAPS.vaultDepositUsdc; // 1_000_000n (1 USDC)
  // Prefer 0.95 USDC (3.95 USDC total peak < 4.00 USDC cap) when it gives >= 0.25 USDC headroom,
  // otherwise use up to 1.00 USDC if needed.
  let deposit = 950_000n;
  if (deposit < minRequired + 250_000n) {
    deposit = maxAllowedByCap;
  }
  if (deposit < minRequired + 50_000n) {
    throw new Error(
      `BTC mark price too high for 4 USDC total cap: required IM+fee=${minRequired}, max counterparty deposit=${maxAllowedByCap}`,
    );
  }
  return {
    notionalMicro,
    imMicro,
    feeMicro,
    minRequired,
    deposit,
  };
}

// Compute microLamports/CU so total priority fee <= targetLamports <= CAPS.priorityFeeLamports.
export function computePriorityFeeMicroLamports(cuLimit, targetLamports = 10_000n) {
  if (!Number.isInteger(cuLimit) || cuLimit <= 0) throw new RangeError('cuLimit must be a positive integer');
  const capped = targetLamports > CAPS.priorityFeeLamports ? CAPS.priorityFeeLamports : targetLamports;
  const microLamports = Number((capped * 1_000_000n) / BigInt(cuLimit));
  const actualLamports = ceilDiv(BigInt(cuLimit) * BigInt(microLamports), 1_000_000n);
  if (actualLamports > CAPS.priorityFeeLamports) {
    throw new Error(`Computed priority fee ${actualLamports} exceeds cap ${CAPS.priorityFeeLamports}`);
  }
  return { microLamports, priorityFeeLamports: actualLamports };
}

export function checkSpendingCap(running, planned) {
  const nextLamports = BigInt(running.lamports) + BigInt(planned.lamports);
  const nextUsdc = BigInt(running.usdc) + BigInt(planned.usdc);
  if (nextLamports > CAPS.lamports) {
    throw new Error(
      `Spending cap exceeded (lamports): running=${running.lamports} + planned=${planned.lamports} = ${nextLamports} > cap=${CAPS.lamports}`,
    );
  }
  if (nextUsdc > CAPS.usdc) {
    throw new Error(
      `Spending cap exceeded (usdc): running=${running.usdc} + planned=${planned.usdc} = ${nextUsdc} > cap=${CAPS.usdc}`,
    );
  }
  return { nextLamports, nextUsdc };
}

export function isOnCurveAddress(address) {
  return PublicKey.isOnCurve(new PublicKey(address).toBytes());
}

export function summarizeOwnerScan(portfolios) {
  const uniqueOwners = new Set();
  const offCurve = [];
  for (const item of portfolios) {
    uniqueOwners.add(item.owner);
    if (!isOnCurveAddress(item.owner)) {
      offCurve.push({ portfolio: item.portfolio, owner: item.owner });
    }
  }
  offCurve.sort((a, b) => a.portfolio.localeCompare(b.portfolio));
  return {
    portfolioCount: portfolios.length,
    uniqueOwnerCount: uniqueOwners.size,
    offCurveCount: offCurve.length,
    offCurve,
  };
}

export function maxInvokeDepthFromLogs(logs) {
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

export function extractRigTxDelta(tx, rigAddress, rigUsdcAtaAddress) {
  const message = tx?.transaction?.message;
  const meta = tx?.meta;
  if (!message || !meta) throw new Error('Missing transaction message or meta');
  const keys = message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const rigIdx = keys.indexOf(rigAddress);
  if (rigIdx < 0) throw new Error(`Rig key ${rigAddress} not found in transaction accountKeys`);
  const preLamports = BigInt(meta.preBalances[rigIdx]);
  const postLamports = BigInt(meta.postBalances[rigIdx]);
  const lamportsOutflow = preLamports - postLamports;

  const ataIdx = keys.indexOf(rigUsdcAtaAddress);
  let preUsdc = null;
  let postUsdc = null;
  let usdcOutflow = 0n;
  if (ataIdx >= 0) {
    const preEntry = (meta.preTokenBalances ?? []).find((b) => b.accountIndex === ataIdx);
    const postEntry = (meta.postTokenBalances ?? []).find((b) => b.accountIndex === ataIdx);
    if (preEntry || postEntry) {
      preUsdc = BigInt(preEntry?.uiTokenAmount?.amount ?? '0');
      postUsdc = BigInt(postEntry?.uiTokenAmount?.amount ?? '0');
      usdcOutflow = preUsdc - postUsdc;
    }
  }
  return {
    preLamports,
    postLamports,
    lamportsOutflow,
    preUsdc,
    postUsdc,
    usdcOutflow,
    feeLamports: BigInt(meta.fee ?? 0),
    computeUnits: meta.computeUnitsConsumed ?? null,
    maxInvokeDepth: maxInvokeDepthFromLogs(meta.logMessages),
    accountCount: keys.length,
  };
}

export function buildAnnotatedTxRecord({
  name,
  signature,
  programId,
  signer,
  expectedError = null,
  slot,
  txBytes,
  accountCount,
  computeUnits,
  maxInvokeDepth,
  feeLamports,
  priorityFeeLamports,
  rigOutflowLamports,
  rigOutflowUsdc,
  before,
  after,
  simulation,
  extra = {},
}) {
  return {
    name,
    signature,
    programId,
    signer,
    expectedError,
    slot,
    txBytes,
    accountCount,
    computeUnits,
    maxInvokeDepth,
    feeLamports: String(feeLamports),
    priorityFeeLamports: String(priorityFeeLamports),
    rigOutflow: {
      lamports: String(rigOutflowLamports),
      usdc: String(rigOutflowUsdc),
    },
    before,
    after,
    simulation,
    ...extra,
  };
}

export function serializePortfolio(p) {
  if (!p) return null;
  return {
    owner: p.owner,
    ownerOffCurve: !isOnCurveAddress(p.owner),
    capital: String(p.capital),
    capitalUsdc: formatRaw6(p.capital),
    legCount: p.legCount,
    totalLockedMm: String(p.totalLockedMm),
    matcherCtx: p.matcherCtx,
    legs: p.legs.map((l) => ({
      slot: l.slot,
      side: l.side === SIDE_LONG ? 'long' : l.side === SIDE_SHORT ? 'short' : String(l.side),
      marketId: String(l.marketId),
      market: l.market,
      rawBasis: String(l.rawBasis),
      posPnl: String(l.posPnl),
      lockedMm: String(l.lockedMm),
    })),
  };
}
