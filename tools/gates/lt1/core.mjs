// G-LT1 core: pure helpers for long-tail token screening, SPL/Token-2022 mint decoding,
// dual-RPC verification, exact decimal parsing, risk-model projection, and candidate ranking.
// No network calls, no environment reads, no secrets.
import { createHash } from 'node:crypto';
import {
  abs,
  add,
  calculateLiquidityAdjustedUsd,
  calculateMaxSaleUsd,
  calculatePoolImpactBps,
  compare,
  divide,
  multiply,
  normalize,
  quantize,
  subtract,
  tokenSideReserveUsd,
} from '@opensquadron/risk';

export const COINGECKO_PRO_HOST = 'https://pro-api.coingecko.com/api/v3';
export const COINGECKO_PRO_HEADER = 'x-cg-pro-api-key';
export const CMC_PRO_HOST = 'https://pro-api.coinmarketcap.com';
export const CMC_PRO_HEADER = 'X-CMC_PRO_API_KEY';
export const JUPITER_LITE_HOST = 'https://lite-api.jup.ag';
export const JUPITER_QUOTE_PATH = '/swap/v1/quote';

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export const DEMO_SIZE_USDC = '25';
export const DEMO_SIZE_USDC_RAW = '25000000';
export const REHEARSAL_SIZE_USDC = '10';
export const REHEARSAL_SIZE_USDC_RAW = '10000000';
export const IMPACT_MIN_FRACTION = '0.015';
export const IMPACT_MAX_FRACTION = '0.030';
export const IMPACT_MIN_PERCENT = '1.5';
export const IMPACT_MAX_PERCENT = '3.0';
export const IMPACT_TARGET_CENTER_PERCENT = '2.25';
export const POOL_IMPACT_CAP_BPS = 100;

export const BUDGETS = Object.freeze({
  coingecko: Object.freeze({ maxRequests: 80, minGapMs: 1550 }),
  cmc: Object.freeze({ maxCredits: 20, maxRequests: 25, minGapMs: 1550 }),
  jupiter: Object.freeze({ maxRequests: 80, minGapMs: 1050 }),
});

/** SPL Token-2022 TLV ExtensionType discriminant table (matches @solana/spl-token). */
export const TOKEN_2022_EXTENSIONS = Object.freeze({
  0: 'Uninitialized',
  1: 'TransferFeeConfig',
  2: 'TransferFeeAmount',
  3: 'MintCloseAuthority',
  4: 'ConfidentialTransferMint',
  5: 'ConfidentialTransferAccount',
  6: 'DefaultAccountState',
  7: 'ImmutableOwner',
  8: 'MemoTransfer',
  9: 'NonTransferable',
  10: 'InterestBearingConfig',
  11: 'CpiGuard',
  12: 'PermanentDelegate',
  13: 'NonTransferableAccount',
  14: 'TransferHook',
  15: 'TransferHookAccount',
  18: 'MetadataPointer',
  19: 'TokenMetadata',
  20: 'GroupPointer',
  21: 'TokenGroup',
  22: 'GroupMemberPointer',
  23: 'TokenGroupMember',
  25: 'ScaledUiAmountConfig',
  26: 'PausableConfig',
  27: 'PausableAccount',
  28: 'PermissionedBurn',
});

const HARD_REJECT_EXTENSIONS = new Set([
  1, // TransferFeeConfig
  9, // NonTransferable
  12, // PermanentDelegate
  14, // TransferHook
  26, // PausableConfig
  28, // PermissionedBurn
]);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MINT_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isValidAddress(value) {
  return typeof value === 'string' && MINT_REGEX.test(value);
}

/** Encode arbitrary bytes (e.g. 32-byte Solana pubkey) to canonical Base58. */
export function encodeBase58(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected Uint8Array');
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const rem = Number(value % 58n);
    encoded = BASE58_ALPHABET[rem] + encoded;
    value /= 58n;
  }
  return '1'.repeat(leadingZeros) + encoded;
}

/** Quote all JSON numeric literals before JSON.parse so financial values never touch JS floats. */
export function parseWireJson(text) {
  const quoted = String(text).replace(
    /"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (token, offset) => {
      if (token.startsWith('"')) return token;
      if (String(text).slice(offset + token.length).trimStart().startsWith(':')) {
        throw new SyntaxError('Invalid JSON key');
      }
      return JSON.stringify(token);
    },
  );
  return JSON.parse(quoted);
}

/** Expand an unsigned decimal or scientific-notation string into plain exact decimal notation. */
export function expandUnsignedDecimal(raw) {
  if (typeof raw !== 'string') throw new TypeError('Expected string decimal');
  const trimmed = raw.trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) throw new Error(`Invalid unsigned decimal: ${raw}`);
  const whole = match[1];
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000 || trimmed.length > 4096) {
    throw new Error('Decimal out of bounds');
  }
  const digits = whole + fraction;
  const point = whole.length + exponent;
  const expanded = point <= 0
    ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length
      ? digits + '0'.repeat(point - digits.length)
      : digits.slice(0, point) + '.' + digits.slice(point);
  return normalize(expanded.replace(/^0+(?=\d)/, ''));
}

export function expandSignedDecimal(raw) {
  if (typeof raw !== 'string') throw new TypeError('Expected string decimal');
  const trimmed = raw.trim();
  const negative = trimmed.startsWith('-');
  const magnitude = expandUnsignedDecimal(negative ? trimmed.slice(1) : trimmed);
  if (negative && compare(magnitude, '0') === 0) return '0';
  return negative ? `-${magnitude}` : magnitude;
}

export function optionalUnsignedDecimal(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  return expandUnsignedDecimal(String(raw));
}

export function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (secret && secret.length > 0) out = out.split(secret).join('[redacted]');
  }
  return out;
}

export function assertNoSecrets(text, secrets = []) {
  const haystack = String(text);
  for (const secret of secrets) {
    if (secret && secret.length > 0 && haystack.includes(secret)) {
      throw new Error('SECRET_LEAK_GUARD: refusing to emit text containing a secret');
    }
  }
}

/** Spaced, capped request/credit budget with injectable clock and sleep for deterministic tests. */
export function createPacedBudget({
  name,
  maxRequests,
  maxCredits = Infinity,
  minGapMs,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  let requests = 0;
  let credits = 0;
  let lastAt = -Infinity;
  return {
    get requests() { return requests; },
    get credits() { return credits; },
    get remainingRequests() { return maxRequests - requests; },
    get remainingCredits() { return Number.isFinite(maxCredits) ? maxCredits - credits : null; },
    async acquire(projectedCredits = 0) {
      if (requests >= maxRequests) {
        throw new Error(`${name} request budget exhausted (${maxRequests})`);
      }
      if (credits + projectedCredits > maxCredits) {
        throw new Error(`${name} credit budget would be exceeded (${credits} + ${projectedCredits} > ${maxCredits})`);
      }
      const wait = lastAt + minGapMs - now();
      if (wait > 0) await sleep(wait);
      requests++;
      lastAt = now();
    },
    recordCredits(delta) {
      if (typeof delta === 'number' && Number.isInteger(delta) && delta > 0) {
        credits += delta;
        if (credits > maxCredits) {
          throw new Error(`${name} credit budget exceeded (${credits} > ${maxCredits})`);
        }
      }
    },
  };
}

/**
 * Compare normalized account payloads read from two independent RPC endpoints byte for byte.
 * Any disagreement is a hard Stop (ENDPOINT_MISMATCH).
 */
export function assertDualRpcEqual(first, second, label = 'account') {
  const canonical = (acct) => {
    if (acct === null) return null;
    return {
      owner: String(acct.owner),
      lamports: String(acct.lamports),
      executable: Boolean(acct.executable),
      dataBase64: String(acct.dataBase64),
    };
  };
  const a = canonical(first);
  const b = canonical(second);
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`ENDPOINT_MISMATCH: dual-RPC disagreement for ${label}`);
  }
  return {
    account: a,
    dataSha256: a ? sha256Hex(Buffer.from(a.dataBase64, 'base64')) : null,
  };
}

/**
 * Decode a raw SPL Token or SPL Token-2022 Mint account (base 82 bytes plus Token-2022 TLV extensions).
 * Rejects Token-2022 mints with TransferHook, TransferFeeConfig, PermanentDelegate, NonTransferable,
 * PausableConfig, PermissionedBurn, or DefaultAccountState = Frozen, as well as any active freezeAuthority.
 */
export function decodeMintAccount({ owner, dataBase64 }) {
  if (owner !== TOKEN_PROGRAM_ID && owner !== TOKEN_2022_PROGRAM_ID) {
    return {
      tokenProgram: owner,
      tokenProgramLabel: 'unknown',
      isInitialized: false,
      decimals: null,
      supplyRaw: null,
      mintAuthority: null,
      freezeAuthority: null,
      token2022Extensions: [],
      hasTransferFee: false,
      hasTransferHook: false,
      defaultAccountStateFrozen: false,
      eligible: false,
      rejectionReasons: [`unsupported token program owner: ${owner}`],
    };
  }

  const bytes = Buffer.from(dataBase64, 'base64');
  if (bytes.length < 82) {
    return {
      tokenProgram: owner,
      tokenProgramLabel: owner === TOKEN_PROGRAM_ID ? 'spl-token' : 'token-2022',
      isInitialized: false,
      decimals: null,
      supplyRaw: null,
      mintAuthority: null,
      freezeAuthority: null,
      token2022Extensions: [],
      hasTransferFee: false,
      hasTransferHook: false,
      defaultAccountStateFrozen: false,
      eligible: false,
      rejectionReasons: [`mint account too short (${bytes.length} bytes < 82)`],
    };
  }

  const mintAuthOption = bytes.readUInt32LE(0);
  const mintAuthority = mintAuthOption === 1 ? encodeBase58(bytes.subarray(4, 36)) : null;
  const supplyRaw = bytes.readBigUInt64LE(36).toString();
  const decimals = bytes[44];
  const isInitialized = bytes[45] === 1;
  const freezeAuthOption = bytes.readUInt32LE(46);
  const freezeAuthority = freezeAuthOption === 1 ? encodeBase58(bytes.subarray(50, 82)) : null;

  const rejectionReasons = [];
  if (mintAuthOption !== 0 && mintAuthOption !== 1) {
    rejectionReasons.push(`invalid mintAuthority option: ${mintAuthOption}`);
  }
  if (freezeAuthOption !== 0 && freezeAuthOption !== 1) {
    rejectionReasons.push(`invalid freezeAuthority option: ${freezeAuthOption}`);
  }
  if (!isInitialized) rejectionReasons.push('mint account is not initialized');
  if (freezeAuthority !== null) rejectionReasons.push(`active freeze authority: ${freezeAuthority}`);

  const extensions = [];
  let hasTransferFee = false;
  let hasTransferHook = false;
  let defaultAccountStateFrozen = false;

  if (owner === TOKEN_2022_PROGRAM_ID && bytes.length > 82) {
    if (bytes.length < 166) {
      rejectionReasons.push(`malformed Token-2022 mint extension padding (${bytes.length} bytes)`);
    } else if (bytes[165] !== 1) {
      rejectionReasons.push(`unexpected Token-2022 AccountType byte ${bytes[165]} (expected 1=Mint)`);
    } else {
      let offset = 166;
      while (offset + 4 <= bytes.length) {
        const typeId = bytes.readUInt16LE(offset);
        const length = bytes.readUInt16LE(offset + 2);
        offset += 4;
        if (typeId === 0) break; // Uninitialized terminator
        if (offset + length > bytes.length) {
          rejectionReasons.push(`truncated Token-2022 TLV extension type ${typeId}`);
          break;
        }
        const payload = bytes.subarray(offset, offset + length);
        const name = TOKEN_2022_EXTENSIONS[typeId] ?? `Unknown(${typeId})`;
        extensions.push({ typeId, name, length });
        if (typeId === 1) hasTransferFee = true;
        if (typeId === 14) hasTransferHook = true;
        if (HARD_REJECT_EXTENSIONS.has(typeId)) {
          rejectionReasons.push(`rejected Token-2022 extension: ${name}`);
        }
        if (typeId === 6 && length >= 1 && payload[0] === 2) {
          defaultAccountStateFrozen = true;
          rejectionReasons.push('rejected Token-2022 extension: DefaultAccountState(Frozen)');
        }
        offset += length;
      }
    }
  }

  return {
    tokenProgram: owner,
    tokenProgramLabel: owner === TOKEN_PROGRAM_ID ? 'spl-token' : 'token-2022',
    isInitialized,
    decimals,
    supplyRaw,
    mintAuthority,
    freezeAuthority,
    token2022Extensions: extensions,
    hasTransferFee,
    hasTransferHook,
    defaultAccountStateFrozen,
    eligible: rejectionReasons.length === 0,
    rejectionReasons,
  };
}

/**
 * Interpret Jupiter /swap/v1/quote `priceImpactPct`, which is a decimal fraction string
 * (empirically calibrated: "0.02" means 2.0% = 200 bps).
 */
export function parseJupiterImpact(priceImpactPct) {
  if (priceImpactPct === null || priceImpactPct === undefined || priceImpactPct === '') {
    return null;
  }
  const fraction = expandSignedDecimal(String(priceImpactPct));
  const percent = quantize(multiply(fraction, '100'), { places: 4, rounding: 'halfEven' });
  const bps = quantize(multiply(fraction, '10000'), { places: 2, rounding: 'halfEven' });
  const inTargetBand =
    compare(fraction, IMPACT_MIN_FRACTION) >= 0 &&
    compare(fraction, IMPACT_MAX_FRACTION) <= 0;
  return {
    rawFraction: fraction,
    percent,
    bps,
    inTargetBand,
  };
}

/**
 * Compute `@opensquadron/risk` constant-product liquidity-adjusted value and pool-impact cap
 * projections for both the demo size (25 USDC) and rehearsal size (10 USDC).
 */
export function computeRiskProjection({
  mint,
  pools,
  demoSizeUsd = DEMO_SIZE_USDC,
  rehearsalSizeUsd = REHEARSAL_SIZE_USDC,
  poolImpactCapBps = POOL_IMPACT_CAP_BPS,
}) {
  const poolRows = pools.map((p) => ({
    pool: p.address,
    dex: p.dex,
    baseMint: p.baseMint,
    quoteMint: p.quoteMint,
    reserveUsd: p.reserveUsd,
    volume24hUsd: p.volume24hUsd,
    source: 'coingecko',
    observedAt: 0,
  }));

  const sideReserve = tokenSideReserveUsd(poolRows, mint);
  const maxSaleAtCapUsd = quantize(
    calculateMaxSaleUsd(poolImpactCapBps, poolRows, mint),
    { places: 2, rounding: 'floor' },
  );

  function project(sizeUsd) {
    const impactBps = calculatePoolImpactBps(sizeUsd, poolRows, mint);
    const impactPct = quantize(divide(impactBps, '100', { places: 6, rounding: 'halfEven' }), {
      places: 4,
      rounding: 'halfEven',
    });
    const liquidityAdjustedUsd = quantize(
      calculateLiquidityAdjustedUsd(sizeUsd, poolRows, mint),
      { places: 4, rounding: 'floor' },
    );
    const liquidityGapUsd = quantize(subtract(sizeUsd, liquidityAdjustedUsd), {
      places: 4,
      rounding: 'ceil',
    });
    const capBinds = compare(impactBps, String(poolImpactCapBps)) > 0;
    let tranchesAtCap = null;
    if (compare(maxSaleAtCapUsd, '0') > 0) {
      tranchesAtCap = Number(divide(sizeUsd, maxSaleAtCapUsd, { places: 0, rounding: 'ceil' }));
    }
    return {
      sizeUsd: normalize(sizeUsd),
      tokenSideReserveUsd: sideReserve,
      modelImpactBps: impactBps,
      modelImpactPct: impactPct,
      liquidityAdjustedUsd,
      liquidityGapUsd,
      capBps: poolImpactCapBps,
      maxSaleAtCapUsd,
      capBinds,
      tranchesAtCap,
    };
  }

  return {
    tokenSideReserveUsd: sideReserve,
    demo: project(demoSizeUsd),
    rehearsal: project(rehearsalSizeUsd),
  };
}

/**
 * Evaluate all hard qualification rules for a G-LT1 candidate record.
 * Never pads or waives a hard requirement.
 */
export function evaluateCandidate(candidate) {
  const failures = [];

  if (!candidate.onChain || !candidate.onChain.verifiedEqual) {
    failures.push('on-chain mint account not verified equal across both RPC endpoints');
  } else {
    if (!candidate.onChain.eligible) {
      failures.push(...candidate.onChain.rejectionReasons);
    }
  }

  if (!candidate.coingecko || candidate.coingecko.network !== 'solana') {
    failures.push('missing CoinGecko onchain solana network coverage');
  } else {
    if (!candidate.coingecko.primaryPool || !isValidAddress(candidate.coingecko.primaryPool.address)) {
      failures.push('missing CoinGecko onchain pool address');
    } else {
      if (compare(candidate.coingecko.primaryPool.reserveUsd ?? '0', '0') <= 0) {
        failures.push('CoinGecko primary pool reserveUsd <= 0');
      }
      if (compare(candidate.coingecko.primaryPool.volume24hUsd ?? '0', '0') <= 0) {
        failures.push('CoinGecko primary pool 24h volume <= 0');
      }
    }
    if (candidate.coingecko.tokenInfo?.isHoneypot === 'yes') {
      failures.push('CoinGecko onchain token info flags honeypot');
    }
  }

  const buyImpact = parseJupiterImpact(candidate.jupiter?.demoBuy?.priceImpactPct);
  if (!candidate.jupiter?.demoBuy || !buyImpact) {
    failures.push('missing Jupiter quote at demo size (25 USDC)');
  } else if (!buyImpact.inTargetBand) {
    failures.push(
      `Jupiter 25 USDC buy price impact ${buyImpact.percent}% outside target 1.5%..3.0% band`,
    );
  }

  if (!candidate.jupiter?.demoSellRoundTrip || !candidate.jupiter.demoSellRoundTrip.outAmountRaw) {
    failures.push('Jupiter reverse sell quote (token -> USDC) unavailable');
  } else if (
    candidate.jupiter.roundTripRecoveryPct !== null &&
    candidate.jupiter.roundTripRecoveryPct !== undefined &&
    compare(candidate.jupiter.roundTripRecoveryPct, '75') < 0
  ) {
    failures.push(
      `round-trip recovery ${candidate.jupiter.roundTripRecoveryPct}% below 75% sanity floor`,
    );
  }

  return {
    qualified: failures.length === 0,
    failures,
  };
}

/**
 * Deterministic comparator for ranking qualified candidates.
 * Higher preference:
 *   1. Revoked mint authority (in addition to already-required revoked freeze authority)
 *   2. Classic SPL Token program over Token-2022
 *   3. CoinGecko pool-model impact cap (100 bps) binds at 25 USDC (ideal 2..5 tranches for Cut 3)
 *   4. Both CoinGecko coin listing (/simple/token_price/solana) and CoinMarketCap served
 *   5. Either CoinGecko coin listing or CoinMarketCap served
 *   6. Clean round-trip recovery (>= 90%) and sell impact <= 4%
 *   7. Closeness of demo buy impact to center of 1.5%..3.0% band (2.25%)
 *   8. Higher primary-pool 24h USD volume
 */
export function rankCandidates(candidates) {
  const scored = candidates.map((c) => {
    const evalResult = evaluateCandidate(c);
    const mintRevoked = c.onChain?.mintAuthority === null;
    const classicSpl = c.onChain?.tokenProgram === TOKEN_PROGRAM_ID;
    const capBinds = Boolean(c.riskModel?.demo?.capBinds);
    const idealTranches =
      capBinds &&
      typeof c.riskModel?.demo?.tranchesAtCap === 'number' &&
      c.riskModel.demo.tranchesAtCap >= 2 &&
      c.riskModel.demo.tranchesAtCap <= 5;
    const hasCgSimple = Boolean(c.coingecko?.simplePriceUsd);
    const hasCmc = Boolean(c.cmc?.served);
    const sellImpact = parseJupiterImpact(c.jupiter?.demoSellRoundTrip?.priceImpactPct);
    const sellClean =
      Boolean(sellImpact) &&
      compare(sellImpact.percent, '4') <= 0 &&
      compare(c.jupiter?.roundTripRecoveryPct ?? '0', '90') >= 0;
    const buyImpact = parseJupiterImpact(c.jupiter?.demoBuy?.priceImpactPct);
    const centerDistance = buyImpact
      ? abs(subtract(buyImpact.percent, IMPACT_TARGET_CENTER_PERCENT))
      : '999';
    const volume24h = c.coingecko?.primaryPool?.volume24hUsd ?? '0';

    const reasons = [];
    reasons.push(mintRevoked ? 'mint & freeze authorities both revoked' : 'freeze authority revoked (mint authority still set)');
    reasons.push(classicSpl ? 'classic SPL Token program' : 'Token-2022 without transfer fee or transfer hook');
    if (idealTranches) {
      reasons.push(
        `CoinGecko pool-model impact ${c.riskModel.demo.modelImpactPct}% binds 100 bps cap (${c.riskModel.demo.tranchesAtCap} tranches at 25 USDC)`,
      );
    } else if (capBinds) {
      reasons.push(
        `CoinGecko pool-model impact ${c.riskModel.demo.modelImpactPct}% binds 100 bps cap (${c.riskModel.demo.tranchesAtCap} tranches)`,
      );
    } else if (c.riskModel?.demo) {
      reasons.push(
        `CoinGecko summed pool-model impact ${c.riskModel.demo.modelImpactPct}% is below 100 bps cap (Jupiter quotes ${buyImpact?.percent ?? '?'}% due to concentrated/active liquidity)`,
      );
    }
    if (hasCgSimple && hasCmc) reasons.push('served by both CoinGecko main price API and CoinMarketCap');
    else if (hasCgSimple) reasons.push('served by CoinGecko main price API (not listed on CMC)');
    else if (hasCmc) reasons.push('served by CoinMarketCap (onchain-only on CoinGecko)');
    else reasons.push('CoinGecko onchain pools only (not on CoinGecko main coin list or CMC)');
    if (sellClean) {
      reasons.push(
        `clean bidirectional Jupiter route (${buyImpact?.percent}% buy / ${sellImpact?.percent}% sell, ${c.jupiter.roundTripRecoveryPct}% round-trip recovery)`,
      );
    }

    return {
      candidate: c,
      evalResult,
      sortKey: {
        mintRevoked: mintRevoked ? 1 : 0,
        classicSpl: classicSpl ? 1 : 0,
        idealTranches: idealTranches ? 1 : 0,
        capBinds: capBinds ? 1 : 0,
        bothProviders: hasCgSimple && hasCmc ? 1 : 0,
        hasCgSimple: hasCgSimple ? 1 : 0,
        hasCmc: hasCmc ? 1 : 0,
        sellClean: sellClean ? 1 : 0,
        centerDistance,
        volume24h,
      },
      reasons,
    };
  });

  const qualified = scored.filter((item) => item.evalResult.qualified);
  qualified.sort((a, b) => {
    const ka = a.sortKey;
    const kb = b.sortKey;
    for (const field of [
      'mintRevoked',
      'classicSpl',
      'idealTranches',
      'capBinds',
      'bothProviders',
      'hasCgSimple',
      'hasCmc',
      'sellClean',
    ]) {
      if (kb[field] !== ka[field]) return kb[field] - ka[field];
    }
    const distCmp = compare(ka.centerDistance, kb.centerDistance);
    if (distCmp !== 0) return distCmp;
    const volCmp = compare(kb.volume24h, ka.volume24h);
    if (volCmp !== 0) return volCmp;
    return a.candidate.mint.localeCompare(b.candidate.mint);
  });

  return qualified.map((item, idx) => ({
    rank: idx + 1,
    ...item.candidate,
    qualification: {
      qualified: true,
      rankingReasons: item.reasons,
    },
  }));
}

/** Build the final G-LT1 proof document and verify no secret appears in it. */
export function buildProofDocument({
  readAtUtc,
  rpcEndpoints,
  budgets,
  rankedCandidates,
  screenedSummary,
  secrets = [],
}) {
  const shortlist = rankedCandidates.slice(0, 3);
  const qualifiedCount = shortlist.length;
  const status = qualifiedCount >= 1 ? 'PASS' : 'FAIL';
  const top = shortlist[0] ?? null;

  let shortlistNote;
  if (qualifiedCount === 3) {
    shortlistNote = 'Three qualifying Solana long-tail candidates found and ranked; rank 1 is recommended for the demo vault.';
  } else if (qualifiedCount > 0) {
    shortlistNote = `Only ${qualifiedCount} of 3 target candidates qualified under all hard criteria; list is not padded.`;
  } else {
    shortlistNote = 'No candidate qualified under all hard criteria (CoinGecko onchain pool, 1.5%-3.0% Jupiter impact at 25 USDC, no active freeze authority, no Token-2022 transfer hook/fee); fallback in PLAN.md section 5.2 applies.';
  }

  const doc = {
    gate: 'G-LT1',
    status,
    readAtUtc,
    shortlistTarget: 3,
    qualifiedCount,
    shortlistNote,
    demoSize: {
      usdc: DEMO_SIZE_USDC,
      usdcRaw: DEMO_SIZE_USDC_RAW,
      rehearsalUsdc: REHEARSAL_SIZE_USDC,
      rehearsalUsdcRaw: REHEARSAL_SIZE_USDC_RAW,
      targetImpactPctRange: [IMPACT_MIN_PERCENT, IMPACT_MAX_PERCENT],
      jupiterPriceImpactUnit: 'decimal fraction (e.g. "0.02" = 2.0% = 200 bps)',
      poolImpactCapBps: POOL_IMPACT_CAP_BPS,
      rationale:
        'Demo vault holds ~2 SOL and 60 USDC plus ~25 USDC of one long-tail token for Cut 3 (PLAN.md section 5.2 G-LT1, section 11 row 7, O-06b, docs/video/demo-ledger.md D-10); rehearsal vault buys ~10 USDC (F-06d, R-15). At 25 USDC, 1.5% to 3.0% impact demonstrates both liquidity-adjusted valuation below mark and the 1.0% (100 bps) pool-impact cap splitting a rebalance sale into multiple tranches.',
    },
    endpoints: {
      rpc: [...rpcEndpoints],
      coingeckoHost: COINGECKO_PRO_HOST,
      cmcHost: CMC_PRO_HOST,
      jupiterHost: JUPITER_LITE_HOST,
      jupiterQuotePath: JUPITER_QUOTE_PATH,
    },
    budgets,
    recommended: top
      ? {
          rank: top.rank,
          mint: top.mint,
          symbol: top.symbol,
          name: top.name,
          coingeckoPool: top.coingecko.primaryPool.address,
          demoBuyImpactPercent: parseJupiterImpact(top.jupiter.demoBuy.priceImpactPct)?.percent ?? null,
          modelImpactPctAtDemoSize: top.riskModel.demo.modelImpactPct,
          tranchesAtCap: top.riskModel.demo.tranchesAtCap,
          cmcServed: top.cmc.served,
          cmcId: top.cmc.id,
          rationale: top.qualification.rankingReasons.join('; '),
        }
      : null,
    candidates: shortlist,
    screenedSummary,
  };

  const serialized = JSON.stringify(doc, null, 2) + '\n';
  assertNoSecrets(serialized, secrets);
  return { doc, serialized };
}
