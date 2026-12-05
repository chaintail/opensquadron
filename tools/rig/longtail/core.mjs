import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import {
  JUPITER_AGGREGATOR_PROGRAM_ID,
  KEYLESS_JUPITER_HOST,
  MAX_SOLANA_PACKET_BYTES,
  USDC_MINT,
  createJupiterClient,
  decodeSwapDetails,
  extractRouteLabels,
  isSwapRefusalError,
  minimumOutRaw,
  prepareSwapInstructions,
  rawToExact,
} from '@opensquadron/swap';
import {
  compare,
  multiply,
  normalize,
  quantize,
} from '@opensquadron/risk';
import {
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  associatedTokenAddress,
} from '@opensquadron/solana';

export const ENDPOINTS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
]);

export const RIG_ADDRESS = 'J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY';
export const REHEARSAL_VAULT = 'H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE';
export const USDC_DECIMALS = 6;
export const SWAP_USDC_RAW = 10_000_000n;
export const SLIPPAGE_BPS = 100;
export const MAX_PRICE_IMPACT_FRACTION = '0.03';
export const MAX_JUPITER_REQUESTS = 30;
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;
export const DEFAULT_SWAP_CU_LIMIT = 400_000;
export const DEFAULT_TRANSFER_CU_LIMIT = 100_000;
export const DEFAULT_PRIORITY_MICRO_LAMPORTS = 10_000;

export const CAPS = Object.freeze({
  lamports: 10_000_000n,
  usdc: 10_000_000n,
});

const RETRYABLE_FIRST_TRY_CODES = new Set([
  'MESSAGE_TOO_LARGE',
  'ROUTE_UNAVAILABLE',
  'UNSAFE_INSTRUCTIONS',
  'DECODE_MISMATCH',
  'API_ERROR',
]);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const U64_REGEX = /^(0|[1-9][0-9]{0,19})$/;

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const stringify = (value) =>
  `${JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;

export function encodeBase58(bytes) {
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros++;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let out = '';
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  return '1'.repeat(leadingZeros) + out;
}

export function exact(value, label = 'integer') {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    assert(Number.isSafeInteger(value), `unsafe ${label}: ${String(value)}`);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    assert(/^-?(0|[1-9][0-9]*)$/.test(value), `invalid ${label}: ${value}`);
    return BigInt(value);
  }
  throw new TypeError(`invalid ${label}`);
}

export function parseU64String(value, label = 'u64') {
  assert(typeof value === 'string' && U64_REGEX.test(value), `invalid ${label}: ${String(value)}`);
  const parsed = BigInt(value);
  assert(parsed <= 18_446_744_073_709_551_615n, `${label} exceeds u64 max`);
  return parsed;
}

export function ceilDiv(numerator, denominator) {
  const num = exact(numerator, 'numerator');
  const den = exact(denominator, 'denominator');
  assert(num >= 0n && den > 0n, 'invalid ceilDiv operands');
  return num === 0n ? 0n : (num + den - 1n) / den;
}

export function priorityFeeLamports(computeUnitLimit, microLamports) {
  const units = exact(computeUnitLimit, 'computeUnitLimit');
  const price = exact(microLamports, 'microLamports');
  assert(units > 0n && units <= 1_400_000n, `computeUnitLimit out of bounds: ${units}`);
  assert(price >= 0n, `negative microLamports: ${price}`);
  const fee = ceilDiv(units * price, 1_000_000n);
  assert(fee <= MAX_PRIORITY_FEE_LAMPORTS, `priority fee ${fee} exceeds cap ${MAX_PRIORITY_FEE_LAMPORTS}`);
  return fee;
}

export function withinCap(spent, next, caps = CAPS) {
  for (const asset of Object.keys(caps)) {
    const reserve = exact(next[asset], `${asset} reservation`);
    const prior = exact(spent[asset], `${asset} spent`);
    assert(reserve >= 0n, `negative ${asset} spending reservation`);
    assert(prior + reserve <= caps[asset], `${asset} spending cap exceeded (${prior} + ${reserve} > ${caps[asset]})`);
  }
}

export function expandUnsignedDecimal(raw) {
  assert(typeof raw === 'string', 'expected decimal string');
  const trimmed = raw.trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  assert(match, `invalid unsigned decimal: ${raw}`);
  const whole = match[1];
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  assert(Number.isSafeInteger(exponent) && Math.abs(exponent) <= 1000 && trimmed.length <= 4096, 'decimal out of bounds');
  const digits = whole + fraction;
  const point = whole.length + exponent;
  const expanded = point <= 0
    ? `0.${'0'.repeat(-point)}${digits}`
    : point >= digits.length
      ? `${digits}${'0'.repeat(point - digits.length)}`
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return normalize(expanded.replace(/^0+(?=\d)/, ''));
}

export function expandSignedDecimal(raw) {
  assert(typeof raw === 'string', 'expected signed decimal string');
  const trimmed = raw.trim();
  const negative = trimmed.startsWith('-');
  const magnitude = expandUnsignedDecimal(negative ? trimmed.slice(1) : trimmed);
  if (negative && compare(magnitude, '0') === 0) return '0';
  return negative ? `-${magnitude}` : magnitude;
}

export function evaluatePriceImpact(priceImpactPct, maxFraction = MAX_PRICE_IMPACT_FRACTION) {
  assert(
    priceImpactPct !== null && priceImpactPct !== undefined && String(priceImpactPct).trim() !== '',
    'Jupiter quote missing priceImpactPct',
  );
  const fraction = expandSignedDecimal(String(priceImpactPct));
  const maxAllowed = expandUnsignedDecimal(maxFraction);
  const percent = quantize(multiply(fraction, '100'), { places: 4, rounding: 'halfEven' });
  const bps = quantize(multiply(fraction, '10000'), { places: 2, rounding: 'halfEven' });
  const exceedsLimit = compare(fraction, maxAllowed) > 0;
  return {
    rawFraction: fraction,
    percent,
    bps,
    maxFraction: maxAllowed,
    maxPercent: quantize(multiply(maxAllowed, '100'), { places: 2, rounding: 'halfEven' }),
    exceedsLimit,
  };
}

/**
 * Resolve the target long-tail token from proof/gates/lt1.json.
 * Returns { skip: true, reason } whenever G-LT1 did not pass or named no token.
 */
export function selectLongtailTarget(lt1Doc) {
  if (!lt1Doc || typeof lt1Doc !== 'object' || Array.isArray(lt1Doc)) {
    return { skip: true, reason: 'proof/gates/lt1.json is missing or malformed' };
  }
  if (String(lt1Doc.status ?? '').toUpperCase() !== 'PASS') {
    return { skip: true, reason: `G-LT1 status is ${String(lt1Doc.status ?? 'missing')}; no long-tail purchase performed` };
  }
  const recommended = lt1Doc.recommended;
  const candidates = Array.isArray(lt1Doc.candidates) ? lt1Doc.candidates : [];
  if (!recommended || typeof recommended !== 'object' || !recommended.mint) {
    if (candidates.length === 0) {
      return { skip: true, reason: 'G-LT1 named no qualifying long-tail token' };
    }
    return { skip: true, reason: 'G-LT1 did not name a recommended token' };
  }
  const match = candidates.find((c) => c && c.mint === recommended.mint) ?? candidates[0];
  if (!match || match.mint !== recommended.mint) {
    return { skip: true, reason: `G-LT1 recommended mint ${String(recommended.mint)} missing from candidates` };
  }
  const decimals = match.decimals ?? match.onChain?.decimals;
  assert(Number.isInteger(decimals) && decimals >= 0 && decimals <= 255, 'invalid token decimals in G-LT1');
  const mintKey = new PublicKey(match.mint);
  assert.equal(mintKey.toBase58(), match.mint, 'non-canonical mint address in G-LT1');
  return {
    skip: false,
    token: {
      rank: recommended.rank ?? match.rank ?? 1,
      mint: match.mint,
      symbol: String(recommended.symbol ?? match.symbol ?? ''),
      name: String(recommended.name ?? match.name ?? ''),
      decimals,
      coingeckoPool: recommended.coingeckoPool ?? match.coingecko?.primaryPool?.address ?? null,
      lt1TokenProgram: match.onChain?.tokenProgram ?? TOKEN_PROGRAM,
    },
  };
}

/**
 * Decode an SPL Token mint account from raw account info and enforce null mint & freeze authorities.
 */
export function decodeMintAccount(account) {
  assert(account && typeof account === 'object', 'missing mint account');
  const owner = String(account.owner);
  const dataB64 = Array.isArray(account.data) ? account.data[0] : account.data;
  assert(typeof dataB64 === 'string', 'missing base64 mint data');
  const bytes = Buffer.from(dataB64, 'base64');
  const dataSha256 = hash(bytes);
  assert(owner === TOKEN_PROGRAM || owner === TOKEN_2022_PROGRAM, `unexpected mint program owner: ${owner}`);
  assert(bytes.length >= 82, `mint account too short (${bytes.length} bytes)`);
  const mintAuthOption = bytes.readUInt32LE(0);
  assert(mintAuthOption === 0 || mintAuthOption === 1, `invalid mintAuthority option: ${mintAuthOption}`);
  const mintAuthority = mintAuthOption === 1 ? encodeBase58(bytes.subarray(4, 36)) : null;
  const supplyRaw = bytes.readBigUInt64LE(36).toString();
  const decimals = bytes[44];
  const isInitialized = bytes[45] === 1;
  const freezeAuthOption = bytes.readUInt32LE(46);
  assert(freezeAuthOption === 0 || freezeAuthOption === 1, `invalid freezeAuthority option: ${freezeAuthOption}`);
  const freezeAuthority = freezeAuthOption === 1 ? encodeBase58(bytes.subarray(50, 82)) : null;
  return {
    tokenProgram: owner,
    tokenProgramLabel: owner === TOKEN_PROGRAM ? 'spl-token' : 'token-2022',
    isInitialized,
    decimals,
    supplyRaw,
    mintAuthority,
    freezeAuthority,
    dataSha256,
  };
}

export function verifyLongtailMintForPurchase(account, expectedToken) {
  const decoded = decodeMintAccount(account);
  const reasons = [];
  if (decoded.tokenProgram !== TOKEN_PROGRAM) {
    reasons.push(`expected classic SPL Token program ${TOKEN_PROGRAM}, got ${decoded.tokenProgram}`);
  }
  if (!decoded.isInitialized) {
    reasons.push('mint is not initialized');
  }
  if (expectedToken && decoded.decimals !== expectedToken.decimals) {
    reasons.push(`decimals mismatch: expected ${expectedToken.decimals}, got ${decoded.decimals}`);
  }
  if (decoded.mintAuthority !== null) {
    reasons.push(`MINT_AUTHORITY_SET: mintAuthority is ${decoded.mintAuthority}`);
  }
  if (decoded.freezeAuthority !== null) {
    reasons.push(`FREEZE_AUTHORITY_SET: freezeAuthority is ${decoded.freezeAuthority}`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    mintState: decoded,
  };
}

export function decodeTokenAccount(account, expectedMint, expectedOwner, expectedProgram = TOKEN_PROGRAM) {
  assert(account && typeof account === 'object', `missing token account for mint ${expectedMint}`);
  assert.equal(account.owner, expectedProgram, `token account owner program mismatch (${account.owner})`);
  const dataB64 = Array.isArray(account.data) ? account.data[0] : account.data;
  const bytes = Buffer.from(dataB64, 'base64');
  assert.equal(bytes.length, 165, `unexpected SPL token account length ${bytes.length}`);
  const mint = encodeBase58(bytes.subarray(0, 32));
  const owner = encodeBase58(bytes.subarray(32, 64));
  const amount = bytes.readBigUInt64LE(64);
  const state = bytes[108];
  assert.equal(mint, expectedMint, `token account mint mismatch: ${mint} !== ${expectedMint}`);
  assert.equal(owner, expectedOwner, `token account owner mismatch: ${owner} !== ${expectedOwner}`);
  assert.equal(state, 1, `token account must be initialized and unfrozen (state=${state})`);
  return {
    mint,
    owner,
    amount,
    lamports: exact(account.lamports, 'token account lamports'),
    dataSha256: hash(bytes),
  };
}

export function canonicalAccount(account) {
  if (account === null || account === undefined) return null;
  const dataB64 = Array.isArray(account.data) ? account.data[0] : account.data;
  return {
    owner: String(account.owner),
    lamports: exact(account.lamports, 'account lamports').toString(),
    executable: Boolean(account.executable),
    data: String(dataB64),
  };
}

export function assertAccountsEqual(first, second, label = 'accounts') {
  const a = first.map(canonicalAccount);
  const b = second.map(canonicalAccount);
  if (stringify(a) !== stringify(b)) {
    throw new Error(`ENDPOINT_MISMATCH: Stop (${label})`);
  }
  return a;
}

export function canonicalTransaction(tx) {
  if (!tx) return null;
  return {
    slot: exact(tx.slot, 'tx.slot').toString(),
    blockTime: tx.blockTime === null || tx.blockTime === undefined ? null : exact(tx.blockTime, 'tx.blockTime').toString(),
    version: tx.version ?? 'legacy',
    transaction: tx.transaction,
    meta: {
      err: tx.meta?.err ?? null,
      fee: exact(tx.meta?.fee ?? 0, 'tx.meta.fee').toString(),
      preBalances: (tx.meta?.preBalances ?? []).map((v) => exact(v, 'preBalance').toString()),
      postBalances: (tx.meta?.postBalances ?? []).map((v) => exact(v, 'postBalance').toString()),
      preTokenBalances: tx.meta?.preTokenBalances ?? [],
      postTokenBalances: tx.meta?.postTokenBalances ?? [],
      loadedAddresses: tx.meta?.loadedAddresses ?? { writable: [], readonly: [] },
      computeUnitsConsumed: tx.meta?.computeUnitsConsumed ?? null,
      logMessages: tx.meta?.logMessages ?? null,
    },
  };
}

export function assertTransactionsEqual(first, second, label = 'getTransaction') {
  const a = canonicalTransaction(first);
  const b = canonicalTransaction(second);
  if (stringify(a) !== stringify(b)) {
    throw new Error(`ENDPOINT_MISMATCH: Stop (${label})`);
  }
  return a;
}

export function rpc(endpoint, { fetchImpl = globalThis.fetch, sleepImpl = sleep } = {}) {
  assert(ENDPOINTS.includes(endpoint), `only approved keyless RPCs allowed: ${endpoint}`);
  let id = 0;
  return async (method, params = []) => {
    for (let attempt = 0; attempt < 7; attempt++) {
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
          signal: AbortSignal.timeout(30_000),
          redirect: 'error',
        });
        if (response.status === 429 || response.status >= 500) {
          await sleepImpl(Math.min(2000 * 2 ** attempt, 30_000));
          continue;
        }
        assert(response.ok, `${method}: HTTP ${response.status} (${endpoint})`);
        const body = await response.json();
        if (body.error?.code === 429 || /too many requests/i.test(body.error?.message ?? '')) {
          await sleepImpl(Math.min(2000 * 2 ** attempt, 30_000));
          continue;
        }
        assert(!body.error, `${method} (${endpoint}): ${JSON.stringify(body.error)}`);
        return body.result;
      } catch (error) {
        if (attempt < 6 && (error?.name === 'TimeoutError' || /fetch failed/i.test(String(error?.message)))) {
          await sleepImpl(Math.min(2000 * 2 ** attempt, 20_000));
          continue;
        }
        throw error;
      }
    }
    throw new Error(`${method} (${endpoint}): rate-limit retry budget exhausted`);
  };
}

export async function readBoth(clients, addresses, { sleepImpl = sleep } = {}) {
  const list = addresses.map(String);
  if (list.length === 0) return { accounts: [], slots: [0, 0] };
  const accounts = [];
  let slots = [];
  // PublicNode accepts at most 10 accounts per getMultipleAccounts call.
  for (let offset = 0; offset < list.length; offset += 8) {
    const chunk = list.slice(offset, offset + 8);
    let agreed = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const snapshots = await Promise.all(
        clients.map((call) => call('getMultipleAccounts', [chunk, { commitment: 'finalized', encoding: 'base64' }])),
      );
      try {
        const normalized = assertAccountsEqual(snapshots[0].value, snapshots[1].value, `getMultipleAccounts(${chunk.join(',')})`);
        agreed = { accounts: normalized, slots: snapshots.map((s) => s.context.slot) };
        break;
      } catch (error) {
        if (attempt === 5) throw error;
        await sleepImpl(2000);
      }
    }
    accounts.push(...agreed.accounts);
    slots = agreed.slots;
  }
  return { accounts, slots };
}

export async function verifiedRent(clients, bytes) {
  const values = await Promise.all(
    clients.map((call) => call('getMinimumBalanceForRentExemption', [bytes, { commitment: 'finalized' }])),
  );
  const first = exact(values[0], 'rent[0]');
  const second = exact(values[1], 'rent[1]');
  assert.equal(first, second, `ENDPOINT_MISMATCH: getMinimumBalanceForRentExemption(${bytes})`);
  return first;
}

export async function verifiedLookupTables(clients, addresses, { sleepImpl = sleep } = {}) {
  const unique = [...new Set(addresses.map(String))];
  if (unique.length === 0) return [];
  const { accounts } = await readBoth(clients, unique, { sleepImpl });
  return unique.map((addr, i) => {
    const acct = accounts[i];
    assert(acct, `missing lookup table ${addr}`);
    assert.equal(acct.owner, AddressLookupTableProgram.programId.toBase58(), `lookup table ${addr} wrong owner ${acct.owner}`);
    const table = new AddressLookupTableAccount({
      key: new PublicKey(addr),
      state: AddressLookupTableAccount.deserialize(Buffer.from(acct.data, 'base64')),
    });
    assert(table.isActive(), `lookup table ${addr} is deactivated`);
    return table;
  });
}

export function contractIxToWeb3(ix) {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.keys.map((k) => ({
      pubkey: new PublicKey(k.pubkey),
      isSigner: Boolean(k.isSigner),
      isWritable: Boolean(k.isWritable),
    })),
    data: Buffer.from(ix.dataB64, 'base64'),
  });
}

function buildDecodeContext(userAddress, sellAsset, buyAsset) {
  const assets = new Map([
    [sellAsset.mint, sellAsset],
    [buyAsset.mint, buyAsset],
  ]);
  const tokenAccounts = new Map();
  for (const prog of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    tokenAccounts.set(associatedTokenAddress(userAddress, sellAsset.mint, prog), sellAsset);
    tokenAccounts.set(associatedTokenAddress(userAddress, buyAsset.mint, prog), buyAsset);
  }
  return { assets, tokenAccounts };
}

function validatePlainQuote(quote, { sellMint, buyMint, sellAmountRaw, slippageBps }) {
  assert(quote && typeof quote === 'object', 'missing Jupiter quote response');
  assert.equal(quote.swapMode, 'ExactIn', `unsupported swapMode=${String(quote.swapMode)}`);
  assert(quote.platformFee === null || quote.platformFee === undefined, 'platform fees are not permitted');
  assert.equal(quote.inputMint, sellMint, `quote inputMint mismatch (${quote.inputMint})`);
  assert.equal(quote.outputMint, buyMint, `quote outputMint mismatch (${quote.outputMint})`);
  const inAmount = parseU64String(quote.inAmount, 'quote.inAmount');
  assert.equal(inAmount, sellAmountRaw, `quote inAmount ${inAmount} disagrees with ${sellAmountRaw}`);
  const outAmount = parseU64String(quote.outAmount, 'quote.outAmount');
  assert(outAmount > 0n, 'Jupiter quote returned zero output');
  assert.equal(quote.slippageBps, slippageBps, `quote slippageBps ${quote.slippageBps} disagrees with ${slippageBps}`);
  return outAmount;
}

/**
 * Quote and build a plain-wallet Jupiter swap using @opensquadron/swap's client,
 * instruction sanitizer, fail-closed binary swap decoder, and routed-then-direct fallback.
 *
 * Unlike Squads vault swaps (buildSwapPlan), plain wallet swaps do not traverse Squads CPI
 * and are not restricted to the G-S1 3-DEX vault-CPI allow-list.
 */
export async function buildPlainWalletSwap({
  client,
  userAddress,
  token,
  sellAmountRaw = SWAP_USDC_RAW,
  slippageBps = SLIPPAGE_BPS,
  maxPriceImpactFraction = MAX_PRICE_IMPACT_FRACTION,
  onlyDirectRoutes = false,
}) {
  const jupClient = client ?? createJupiterClient({ maxRequests: MAX_JUPITER_REQUESTS, minIntervalMs: 1050 });
  const sellAsset = { mint: USDC_MINT, symbol: 'USDC', decimals: USDC_DECIMALS };
  const buyAsset = { mint: token.mint, symbol: token.symbol || 'OTK', decimals: token.decimals };
  const modes = onlyDirectRoutes ? ['direct'] : ['routed', 'direct'];
  const attempts = [];
  let lastError = null;

  for (let i = 0; i < modes.length; i++) {
    const mode = modes[i];
    const direct = mode === 'direct';
    let routeLabels;
    try {
      const quote = await jupClient.quote({
        inputMint: USDC_MINT,
        outputMint: token.mint,
        amount: sellAmountRaw.toString(),
        slippageBps,
        onlyDirectRoutes: direct,
      });
      const outAmountRaw = validatePlainQuote(quote, {
        sellMint: USDC_MINT,
        buyMint: token.mint,
        sellAmountRaw,
        slippageBps,
      });
      routeLabels = extractRouteLabels(quote);

      const impact = evaluatePriceImpact(quote.priceImpactPct, maxPriceImpactFraction);
      if (impact.exceedsLimit) {
        const err = new Error(
          `PRICE_IMPACT_EXCEEDED: Jupiter quote price impact ${impact.percent}% (${impact.rawFraction}) exceeds ${impact.maxPercent}% cap`,
        );
        err.code = 'PRICE_IMPACT_EXCEEDED';
        err.impact = impact;
        err.quote = quote;
        throw err;
      }

      const swapInstructions = await jupClient.swapInstructions({
        quoteResponse: quote,
        userPublicKey: userAddress,
        wrapAndUnwrapSol: false,
      });

      const prepared = prepareSwapInstructions({
        swapResponse: swapInstructions,
        vault: userAddress,
        sellSplMint: USDC_MINT,
        buySplMint: token.mint,
        sellAmountRaw,
        sellIsNativeSol: false,
        buyIsNativeSol: false,
      });

      const frozenMinOutRaw = minimumOutRaw(outAmountRaw, slippageBps);
      const decoded = decodeSwapDetails(prepared.swapInstruction, buildDecodeContext(userAddress, sellAsset, buyAsset));
      if (!decoded) {
        const err = new Error('Built Jupiter swap instruction failed fail-closed swap decoding');
        err.code = 'DECODE_MISMATCH';
        throw err;
      }
      if (
        decoded.user !== userAddress ||
        decoded.sourceMint !== USDC_MINT ||
        decoded.destMint !== token.mint ||
        decoded.inAmountRaw !== sellAmountRaw.toString() ||
        decoded.quotedOutAmountRaw !== quote.outAmount ||
        decoded.minBuyAmountRaw !== frozenMinOutRaw.toString() ||
        decoded.slippageBps !== slippageBps
      ) {
        const err = new Error('Decoded swap instruction parameters disagree with the requested quote');
        err.code = 'DECODE_MISMATCH';
        throw err;
      }

      const attemptLabel = i === 0 ? (direct ? 'direct' : 'routed') : 'direct-fallback';
      attempts.push({ mode, ok: true, routeLabels });

      return {
        attempt: attemptLabel,
        attempts,
        quote,
        impact,
        swapInstructions,
        prepared,
        decoded,
        routeLabels,
        quotedOutRaw: quote.outAmount,
        frozenMinOutRaw: frozenMinOutRaw.toString(),
        slippageBps,
        requestsUsed: jupClient.requestCount(),
        web3Instructions: prepared.instructions.map(contractIxToWeb3),
      };
    } catch (error) {
      if (error?.code === 'PRICE_IMPACT_EXCEEDED') {
        throw error;
      }
      const code = isSwapRefusalError(error) ? error.code : (error?.code ?? 'UNKNOWN');
      attempts.push({
        mode,
        ok: false,
        ...(routeLabels ? { routeLabels } : {}),
        refusalCode: code,
        detail: error instanceof Error ? error.message : String(error),
      });
      lastError = error;
      if (i + 1 < modes.length && RETRYABLE_FIRST_TRY_CODES.has(code)) {
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('No swap route available');
}

export function compileBoundedV0Tx({
  payerKey,
  recentBlockhash,
  instructions,
  lookupTables = [],
  computeUnitLimit,
  microLamports = DEFAULT_PRIORITY_MICRO_LAMPORTS,
}) {
  const prioFee = priorityFeeLamports(computeUnitLimit, microLamports);
  const fullInstructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }),
    ...(microLamports > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })] : []),
    ...instructions,
  ];
  const message = new TransactionMessage({
    payerKey,
    recentBlockhash,
    instructions: fullInstructions,
  }).compileToV0Message(lookupTables);
  const transaction = new VersionedTransaction(message);
  const serializedSize = transaction.serialize().length;
  assert(
    serializedSize <= MAX_SOLANA_PACKET_BYTES,
    `MESSAGE_TOO_LARGE: compiled v0 transaction is ${serializedSize} bytes (max ${MAX_SOLANA_PACKET_BYTES})`,
  );
  return {
    transaction,
    serializedSize,
    computeUnitLimit,
    microLamports,
    priorityFeeLamports: prioFee,
  };
}

export function buildVaultTransferInstructions({
  rigPubkey,
  vaultPubkey,
  mintPubkey,
  amountRaw,
  decimals,
  createVaultAta,
  closeRigAta = true,
  tokenProgramId = TOKEN_PROGRAM_ID,
}) {
  const amount = exact(amountRaw, 'transfer amount');
  assert(amount > 0n, 'transfer amount must be positive');
  const rigAta = getAssociatedTokenAddressSync(mintPubkey, rigPubkey, false, tokenProgramId, ASSOCIATED_TOKEN_PROGRAM_ID);
  const vaultAta = getAssociatedTokenAddressSync(mintPubkey, vaultPubkey, true, tokenProgramId, ASSOCIATED_TOKEN_PROGRAM_ID);
  const instructions = [];
  if (createVaultAta) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        rigPubkey,
        vaultAta,
        vaultPubkey,
        mintPubkey,
        tokenProgramId,
        ASSOCIATED_TOKEN_PROGRAM_ID,
      ),
    );
  }
  instructions.push(
    createTransferCheckedInstruction(
      rigAta,
      mintPubkey,
      vaultAta,
      rigPubkey,
      amount,
      decimals,
      [],
      tokenProgramId,
    ),
  );
  if (closeRigAta) {
    instructions.push(
      createCloseAccountInstruction(
        rigAta,
        rigPubkey,
        rigPubkey,
        [],
        tokenProgramId,
      ),
    );
  }
  return {
    rigAta,
    vaultAta,
    instructions,
  };
}

export function extractTokenDeltaFromMeta(meta, allKeys, tokenAccountAddress) {
  const index = allKeys.indexOf(tokenAccountAddress);
  if (index < 0) return { pre: 0n, post: 0n, delta: 0n };
  const findAmount = (list) => {
    const row = (list ?? []).find((t) => t.accountIndex === index);
    return row ? parseU64String(String(row.uiTokenAmount.amount), 'uiTokenAmount.amount') : 0n;
  };
  const pre = findAmount(meta.preTokenBalances);
  const post = findAmount(meta.postTokenBalances);
  return { pre, post, delta: post - pre };
}

export function buildSkippedProof({
  reason,
  lt1Path = 'proof/gates/lt1.json',
  lt1Sha256 = null,
  rigProofPath = 'proof/rig.json',
  rigProofSha256 = null,
  rigAddress = RIG_ADDRESS,
  rehearsalVault = REHEARSAL_VAULT,
}) {
  return {
    task: 'F-06d',
    network: 'mainnet-beta',
    status: 'SKIPPED',
    reason,
    endpoints: [...ENDPOINTS],
    rig: rigAddress,
    squadron: {
      name: 'rehearsal',
      vault: rehearsalVault,
    },
    sourceGates: {
      lt1: { path: lt1Path, sha256: lt1Sha256 },
      rig: { path: rigProofPath, sha256: rigProofSha256 },
    },
    caps: {
      lamports: CAPS.lamports.toString(),
      usdc: CAPS.usdc.toString(),
      maxPriorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS.toString(),
    },
    spent: {
      lamports: '0',
      usdc: '0',
    },
    transactions: [],
  };
}

export {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  KEYLESS_JUPITER_HOST,
  TOKEN_PROGRAM,
  TOKEN_PROGRAM_ID,
  USDC_MINT,
  associatedTokenAddress,
  createJupiterClient,
  minimumOutRaw,
  rawToExact,
};
