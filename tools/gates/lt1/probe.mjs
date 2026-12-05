// G-LT1 probe: discover, verify, and rank three qualifying Solana long-tail tokens for the demo vault.
// Read-only HTTP GET/POST (RPC) only; sends no transaction and moves no funds.
//
// Usage:
//   set -a; . /home/claude/.secrets/opensquadron/coingecko.env; . /home/claude/.secrets/opensquadron/cmc.env; set +a
//   node tools/gates/lt1/probe.mjs
//
// Keys are read only from COINGECKO_API_KEY and CMC_API_KEY, sent only in provider headers, and never
// printed, logged, placed in URLs, or written. Budgets enforced in code:
//   - CoinGecko Pro (pro-api.coingecko.com): <= 80 requests total, >= 1.55 s apart
//   - CoinMarketCap (pro-api.coinmarketcap.com): <= 20 credits total, >= 1.55 s apart
//   - Jupiter keyless (lite-api.jup.ag): <= 80 requests total, >= 1.05 s apart
//   - Public Solana RPC: both endpoints read from proof/rig.json, byte-for-byte equal check
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { abs, add, compare, divide, multiply, quantize, subtract } from '@opensquadron/risk';
import {
  BUDGETS,
  CMC_PRO_HEADER,
  CMC_PRO_HOST,
  COINGECKO_PRO_HEADER,
  COINGECKO_PRO_HOST,
  DEMO_SIZE_USDC_RAW,
  JUPITER_LITE_HOST,
  JUPITER_QUOTE_PATH,
  REHEARSAL_SIZE_USDC_RAW,
  TOKEN_PROGRAM_ID,
  USDC_MINT,
  WSOL_MINT,
  assertDualRpcEqual,
  assertNoSecrets,
  buildProofDocument,
  computeRiskProjection,
  createPacedBudget,
  decodeMintAccount,
  evaluateCandidate,
  expandUnsignedDecimal,
  isValidAddress,
  optionalUnsignedDecimal,
  parseJupiterImpact,
  parseWireJson,
  rankCandidates,
  redact,
} from './core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const RIG_PATH = resolve(ROOT, 'proof/rig.json');
const OUT_PATH = resolve(ROOT, 'proof/gates/lt1.json');

const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const EXCLUDED_MINTS = new Set([
  USDC_MINT,
  WSOL_MINT,
  USDT_MINT,
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH', // USDG
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA',  // USDS
  'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr', // EURC
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',  // mSOL
  'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',  // bSOL
  '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj', // stSOL
  'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',  // cbBTC
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC (Wormhole)
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH (Wormhole)
]);
const QUOTE_MINTS = new Set([USDC_MINT, WSOL_MINT, USDT_MINT]);

/**
 * Target total-reserve band across ALL Solana pools for a 25 USDC swap to show 1.5%..3.0% impact:
 * Constant-product math: 25 / (R/2 + 25) = 0.015..0.030 => R = $1,617..$3,283.
 * We widen to $900..$4,800 to cover AMM fee / multi-pool / CLMM variance while filtering out deep tokens.
 */
const TOTAL_RESERVE_MIN_USD = '900';
const TOTAL_RESERVE_MAX_USD = '4800';
const TOTAL_RESERVE_BULLSEYE_USD = '2350';

/** Constant-product DEX ids where 25 / (R/2 + 25) closely matches Jupiter's quoted impact. */
const CPMM_DEX_HINTS = new Set(['raydium', 'pumpswap', 'meteora-damm-v2', 'raydium-cpmm', 'orca']);

/** Default CoinGecko megafilter sweeps calibrated to Orca, Raydium, and PumpSwap pools where Jupiter computes real price impact. */
export const DEFAULT_SWEEPS = [
  {
    name: 'orca-listed-p1',
    tier: 'listed',
    query: {
      networks: 'solana',
      dexes: 'orca',
      checks: 'on_coingecko',
      reserve_in_usd_min: '2200',
      reserve_in_usd_max: '8500',
      fdv_usd_max: '30000000',
      h24_volume_usd_min: '20',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '1',
    },
  },
  {
    name: 'orca-listed-p2',
    tier: 'listed',
    query: {
      networks: 'solana',
      dexes: 'orca',
      checks: 'on_coingecko',
      reserve_in_usd_min: '2200',
      reserve_in_usd_max: '8500',
      fdv_usd_max: '30000000',
      h24_volume_usd_min: '20',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '2',
    },
  },
  {
    name: 'raydium-listed-p1',
    tier: 'listed',
    query: {
      networks: 'solana',
      dexes: 'raydium',
      checks: 'on_coingecko',
      reserve_in_usd_min: '1800',
      reserve_in_usd_max: '6500',
      fdv_usd_max: '30000000',
      h24_volume_usd_min: '20',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '1',
    },
  },
  {
    name: 'pumpswap-listed-p1',
    tier: 'listed',
    query: {
      networks: 'solana',
      dexes: 'pumpswap',
      checks: 'on_coingecko',
      reserve_in_usd_min: '4000',
      reserve_in_usd_max: '9500',
      fdv_usd_max: '5000000',
      h24_volume_usd_min: '500',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '1',
    },
  },
  {
    name: 'orca-listed-p3',
    tier: 'fallback',
    query: {
      networks: 'solana',
      dexes: 'orca',
      checks: 'on_coingecko',
      reserve_in_usd_min: '2500',
      reserve_in_usd_max: '9000',
      fdv_usd_max: '30000000',
      h24_volume_usd_min: '20',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '3',
    },
  },
  {
    name: 'pumpswap-listed-p2',
    tier: 'fallback',
    query: {
      networks: 'solana',
      dexes: 'pumpswap',
      checks: 'on_coingecko',
      reserve_in_usd_min: '4000',
      reserve_in_usd_max: '9500',
      fdv_usd_max: '5000000',
      h24_volume_usd_min: '500',
      sort: 'h24_volume_usd_desc',
      include: 'base_token,quote_token,dex',
      page: '2',
    },
  },
];

export function loadRigEndpoints(rigPath = RIG_PATH) {
  const doc = JSON.parse(readFileSync(rigPath, 'utf8'));
  const endpoints = doc.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length !== 2) {
    throw new Error('proof/rig.json must list exactly two RPC endpoints');
  }
  return endpoints.map(String);
}

function stripSolanaPrefix(id) {
  return typeof id === 'string' && id.startsWith('solana_') ? id.slice(7) : null;
}

/** Parse candidate tokens out of a CoinGecko /onchain/pools/megafilter response. */
export function extractMegafilterCandidates(wireBody) {
  const includedTokens = new Map();
  const includedDexes = new Map();
  for (const item of Array.isArray(wireBody?.included) ? wireBody.included : []) {
    if (item?.type === 'token' && typeof item.id === 'string') {
      includedTokens.set(item.id, item.attributes ?? {});
    }
    if (item?.type === 'dex' && typeof item.id === 'string') {
      includedDexes.set(item.id, item.attributes?.name ?? item.id);
    }
  }

  const extracted = [];
  for (const row of Array.isArray(wireBody?.data) ? wireBody.data : []) {
    const attrs = row?.attributes ?? {};
    const rel = row?.relationships ?? {};
    const baseId = rel.base_token?.data?.id;
    const quoteId = rel.quote_token?.data?.id;
    const dexId = rel.dex?.data?.id ?? 'unknown';
    const baseMint = stripSolanaPrefix(baseId);
    const quoteMint = stripSolanaPrefix(quoteId);
    const poolAddress = attrs.address;
    if (!isValidAddress(baseMint) || !isValidAddress(quoteMint) || !isValidAddress(poolAddress)) continue;

    let targetMint = null;
    let targetTokenId = null;
    if (QUOTE_MINTS.has(quoteMint) && !EXCLUDED_MINTS.has(baseMint)) {
      targetMint = baseMint;
      targetTokenId = baseId;
    } else if (QUOTE_MINTS.has(baseMint) && !EXCLUDED_MINTS.has(quoteMint)) {
      targetMint = quoteMint;
      targetTokenId = quoteId;
    } else {
      continue;
    }

    const tokenAttrs = includedTokens.get(targetTokenId) ?? {};
    const reserveUsd = optionalUnsignedDecimal(attrs.reserve_in_usd);
    const volume24hUsd = optionalUnsignedDecimal(attrs.volume_usd?.h24);
    if (!reserveUsd || !volume24hUsd) continue;
    if (compare(reserveUsd, '0') <= 0 || compare(volume24hUsd, '0') <= 0) continue;

    extracted.push({
      mint: targetMint,
      symbol: typeof tokenAttrs.symbol === 'string' && tokenAttrs.symbol ? tokenAttrs.symbol : null,
      name: typeof tokenAttrs.name === 'string' && tokenAttrs.name ? tokenAttrs.name : null,
      coingeckoCoinId: typeof tokenAttrs.coingecko_coin_id === 'string' && tokenAttrs.coingecko_coin_id
        ? tokenAttrs.coingecko_coin_id
        : null,
      discoveredPool: {
        address: poolAddress,
        dex: dexId,
        dexName: includedDexes.get(dexId) ?? dexId,
        name: typeof attrs.name === 'string' ? attrs.name : null,
        baseMint,
        quoteMint,
        reserveUsd,
        volume24hUsd,
        createdAt: typeof attrs.pool_created_at === 'string' ? attrs.pool_created_at : null,
      },
    });
  }
  return extracted;
}

/** Parse CoinGecko /onchain/networks/solana/tokens/multi/{addresses} response for total_reserve_in_usd pre-filtering. */
export function parseMultiTokens(wireBody) {
  const byMint = new Map();
  for (const row of Array.isArray(wireBody?.data) ? wireBody.data : []) {
    const attrs = row?.attributes ?? {};
    const addr = attrs.address;
    if (!isValidAddress(addr)) continue;
    byMint.set(addr, {
      address: addr,
      symbol: typeof attrs.symbol === 'string' && attrs.symbol ? attrs.symbol : null,
      name: typeof attrs.name === 'string' && attrs.name ? attrs.name : null,
      coingeckoCoinId: typeof attrs.coingecko_coin_id === 'string' && attrs.coingecko_coin_id
        ? attrs.coingecko_coin_id
        : null,
      totalReserveUsd: optionalUnsignedDecimal(attrs.total_reserve_in_usd),
      volume24hUsd: optionalUnsignedDecimal(attrs.volume_usd?.h24),
      priceUsd: optionalUnsignedDecimal(attrs.price_usd),
    });
  }
  return byMint;
}

/** Parse CoinGecko /onchain/networks/solana/tokens/{mint}/pools response into exact PoolLiquidity rows. */
export function parseTokenPools(wireBody, targetMint) {
  const pools = [];
  for (const row of Array.isArray(wireBody?.data) ? wireBody.data : []) {
    const attrs = row?.attributes ?? {};
    const rel = row?.relationships ?? {};
    const baseMint = stripSolanaPrefix(rel.base_token?.data?.id);
    const quoteMint = stripSolanaPrefix(rel.quote_token?.data?.id);
    const address = attrs.address;
    if (!isValidAddress(address) || !isValidAddress(baseMint) || !isValidAddress(quoteMint)) continue;
    if (baseMint !== targetMint && quoteMint !== targetMint) continue;
    const reserveUsd = optionalUnsignedDecimal(attrs.reserve_in_usd) ?? '0';
    const volume24hUsd = optionalUnsignedDecimal(attrs.volume_usd?.h24) ?? '0';
    pools.push({
      address,
      dex: rel.dex?.data?.id ?? 'unknown',
      name: typeof attrs.name === 'string' ? attrs.name : null,
      baseMint,
      quoteMint,
      reserveUsd,
      volume24hUsd,
      createdAt: typeof attrs.pool_created_at === 'string' ? attrs.pool_created_at : null,
    });
  }
  pools.sort((a, b) => compare(b.reserveUsd, a.reserveUsd) || compare(b.volume24hUsd, a.volume24hUsd));
  return pools;
}

/** Extract a clean Jupiter quote summary using exact decimal strings. */
export function summarizeJupiterQuote(wireQuote, inAmountUsdc = null) {
  if (!wireQuote || typeof wireQuote !== 'object' || !wireQuote.outAmount) return null;
  const impact = parseJupiterImpact(wireQuote.priceImpactPct);
  const routePlan = Array.isArray(wireQuote.routePlan) ? wireQuote.routePlan : [];
  return {
    inMint: String(wireQuote.inputMint),
    inAmountRaw: String(wireQuote.inAmount),
    ...(inAmountUsdc ? { inAmountUsdc } : {}),
    outMint: String(wireQuote.outputMint),
    outAmountRaw: String(wireQuote.outAmount),
    otherAmountThresholdRaw: wireQuote.otherAmountThreshold ? String(wireQuote.otherAmountThreshold) : null,
    slippageBps: wireQuote.slippageBps != null ? Number(wireQuote.slippageBps) : null,
    priceImpactPct: impact ? impact.rawFraction : null,
    impactPercent: impact ? impact.percent : null,
    impactBps: impact ? impact.bps : null,
    swapUsdValue: optionalUnsignedDecimal(wireQuote.swapUsdValue),
    routeHops: routePlan.length,
    routeLabels: routePlan.map((step) => String(step?.swapInfo?.label ?? 'unknown')),
    routeAmmKeys: routePlan.map((step) => String(step?.swapInfo?.ammKey ?? '')).filter(Boolean),
    contextSlot: wireQuote.contextSlot != null ? Number(wireQuote.contextSlot) : null,
  };
}

/** Match a CMC /v2/cryptocurrency/info row to a Solana mint address (coin id 5426). */
function cmcInfoMatchesSolanaMint(row, mint) {
  if (!row || typeof row !== 'object') return false;
  if (row.platform && String(row.platform.id) === '5426' && row.platform.token_address === mint) {
    return true;
  }
  if (Array.isArray(row.contract_address)) {
    return row.contract_address.some(
      (entry) =>
        entry?.contract_address === mint &&
        String(entry?.platform?.coin?.id) === '5426',
    );
  }
  return false;
}

export async function run({
  coingeckoApiKey,
  cmcApiKey,
  rpcEndpoints,
  sweeps = DEFAULT_SWEEPS,
  coingeckoMaxRequests = BUDGETS.coingecko.maxRequests,
  jupiterMaxRequests = BUDGETS.jupiter.maxRequests,
  maxBuyQuoteProbes = 20,
  targetVerifiedPool = 5,
  priorBudget = { coingecko: 0, cmcCredits: 0, jupiter: 0 },
  fetcher = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  log = (line) => console.log(line),
} = {}) {
  if (!coingeckoApiKey) throw new Error('COINGECKO_API_KEY is required');
  if (!Array.isArray(rpcEndpoints) || rpcEndpoints.length !== 2) {
    throw new Error('Exactly two RPC endpoints are required');
  }
  const secrets = [coingeckoApiKey, cmcApiKey].filter(Boolean);

  const cgBudget = createPacedBudget({
    name: 'coingecko',
    maxRequests: Math.min(coingeckoMaxRequests, BUDGETS.coingecko.maxRequests - (priorBudget.coingecko ?? 0)),
    minGapMs: BUDGETS.coingecko.minGapMs,
    now,
    sleep,
  });
  const cmcBudget = createPacedBudget({
    name: 'cmc',
    maxRequests: BUDGETS.cmc.maxRequests,
    maxCredits: BUDGETS.cmc.maxCredits - (priorBudget.cmcCredits ?? 0),
    minGapMs: BUDGETS.cmc.minGapMs,
    now,
    sleep,
  });
  const jupBudget = createPacedBudget({
    name: 'jupiter',
    maxRequests: Math.min(jupiterMaxRequests, BUDGETS.jupiter.maxRequests - (priorBudget.jupiter ?? 0)),
    minGapMs: BUDGETS.jupiter.minGapMs,
    now,
    sleep,
  });

  async function cgGet(path, query = {}) {
    const url = new URL(COINGECKO_PRO_HOST + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      await cgBudget.acquire();
      let status = 0;
      let text = '';
      let wire = null;
      try {
        const res = await fetcher(url, {
          method: 'GET',
          headers: { accept: 'application/json', [COINGECKO_PRO_HEADER]: coingeckoApiKey },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        status = res.status;
        text = await res.text();
        try { wire = parseWireJson(text); } catch { /* non-JSON */ }
      } catch (err) {
        text = `transport: ${err?.name ?? 'Error'}`;
      }
      if (status === 429 && attempt === 0) {
        await sleep(5000);
        continue;
      }
      return { status, wire, error: status === 200 ? null : redact(text, secrets).slice(0, 200) };
    }
    return { status: 0, wire: null, error: 'coingecko retries exhausted' };
  }

  async function cmcGet(path, query = {}, projectedCredits = 1) {
    if (!cmcApiKey) return { status: 0, wire: null, credits: 0, error: 'CMC_API_KEY not set' };
    const url = new URL(CMC_PRO_HOST + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      await cmcBudget.acquire(projectedCredits);
      let status = 0;
      let text = '';
      let wire = null;
      try {
        const res = await fetcher(url, {
          method: 'GET',
          headers: { accept: 'application/json', [CMC_PRO_HEADER]: cmcApiKey },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        status = res.status;
        text = await res.text();
        try { wire = parseWireJson(text); } catch { /* non-JSON */ }
      } catch (err) {
        text = `transport: ${err?.name ?? 'Error'}`;
      }
      const creditRaw = wire?.status?.credit_count;
      const credits = creditRaw != null && /^\d+$/.test(String(creditRaw)) ? Number(creditRaw) : 0;
      cmcBudget.recordCredits(credits);
      if (status === 429 && attempt === 0) {
        await sleep(5000);
        continue;
      }
      return {
        status,
        wire,
        credits,
        error: status === 200 ? null : redact(wire?.status?.error_message ?? text, secrets).slice(0, 200),
      };
    }
    return { status: 0, wire: null, credits: 0, error: 'cmc retries exhausted' };
  }

  async function jupQuote({ inputMint, outputMint, amountRaw, slippageBps = 500 }) {
    const url = new URL(JUPITER_LITE_HOST + JUPITER_QUOTE_PATH);
    url.searchParams.set('inputMint', inputMint);
    url.searchParams.set('outputMint', outputMint);
    url.searchParams.set('amount', String(amountRaw));
    url.searchParams.set('slippageBps', String(slippageBps));
    for (let attempt = 0; attempt < 2; attempt++) {
      await jupBudget.acquire();
      let status = 0;
      let text = '';
      let wire = null;
      try {
        const res = await fetcher(url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
          redirect: 'error',
        });
        status = res.status;
        text = await res.text();
        try { wire = parseWireJson(text); } catch { /* non-JSON */ }
      } catch (err) {
        text = `transport: ${err?.name ?? 'Error'}`;
      }
      if ((status === 429 || status >= 500 || status === 0) && attempt === 0) {
        await sleep(2500);
        continue;
      }
      return { status, wire, error: status === 200 ? null : redact(text, secrets).slice(0, 200) };
    }
    return { status: 0, wire: null, error: 'jupiter retries exhausted' };
  }

  async function rpcSingle(endpoint, method, params) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await fetcher(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(25_000),
          redirect: 'error',
        });
        if (res.status === 429 || res.status >= 500) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        const text = await res.text();
        if (!res.ok) throw new Error(`RPC HTTP ${res.status} (${endpoint})`);
        const body = JSON.parse(text);
        if (body.error) {
          if (body.error.code === 429 || /too many requests/i.test(String(body.error.message ?? ''))) {
            await sleep(1500 * (attempt + 1));
            continue;
          }
          throw new Error(`RPC error (${endpoint}): ${JSON.stringify(body.error)}`);
        }
        return body.result;
      } catch (err) {
        if (attempt < 4 && (err?.name === 'TimeoutError' || /fetch failed/i.test(String(err?.message)))) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw new Error(`RPC retries exhausted for ${endpoint}`);
  }

  async function dualRpcReadMints(mints) {
    const out = new Map();
    for (let i = 0; i < mints.length; i += 8) {
      const batch = mints.slice(i, i + 8);
      if (i > 0) await sleep(600);
      const responses = await Promise.all(
        rpcEndpoints.map((ep) =>
          rpcSingle(ep, 'getMultipleAccounts', [batch, { encoding: 'base64', commitment: 'finalized' }]),
        ),
      );
      const slots = responses.map((r) => Number(r.context?.slot ?? 0));
      for (let j = 0; j < batch.length; j++) {
        const mint = batch[j];
        const norm = responses.map((r) => {
          const v = r.value?.[j];
          if (!v) return null;
          return {
            owner: String(v.owner),
            lamports: String(v.lamports),
            executable: Boolean(v.executable),
            dataBase64: Array.isArray(v.data) ? String(v.data[0]) : String(v.data ?? ''),
          };
        });
        const verified = assertDualRpcEqual(norm[0], norm[1], `mint:${mint}`);
        if (!verified.account) {
          out.set(mint, {
            endpoints: [...rpcEndpoints],
            slots,
            dataSha256: null,
            verifiedEqual: true,
            eligible: false,
            rejectionReasons: ['mint account not found on chain'],
          });
        } else {
          const decoded = decodeMintAccount(verified.account);
          out.set(mint, {
            endpoints: [...rpcEndpoints],
            slots,
            dataSha256: verified.dataSha256,
            verifiedEqual: true,
            ...decoded,
          });
        }
      }
    }
    return out;
  }

  const funnel = {
    sweepsRun: [],
    discoveredMints: 0,
    totalReserveChecked: 0,
    totalReserveRejected: {
      belowMin: 0,
      aboveMax: 0,
      missing: 0,
    },
    onChainChecked: 0,
    onChainRejected: {
      freezeAuthority: 0,
      transferHookOrFee: 0,
      otherExtensionOrProgram: 0,
    },
    jupiterBuyProbed: 0,
    jupiterRejected: {
      noQuote: 0,
      impactBelowMin: 0,
      impactAboveMax: 0,
      negativeImpact: 0,
      roundTripFailedOrLow: 0,
    },
    cgPoolVerified: 0,
    cmcChecked: 0,
    rejectedSamples: [],
  };

  const discovered = new Map();
  const multiMetaCache = new Map();
  const onChainCache = new Map();
  const jupiterQualified = new Map();

  async function processSweepBatch(sweepList) {
    const newMints = [];
    for (const sweep of sweepList) {
      if (cgBudget.remainingRequests < 12) break;
      const res = await cgGet('/onchain/pools/megafilter', sweep.query);
      const rows = res.status === 200 ? extractMegafilterCandidates(res.wire) : [];
      let added = 0;
      for (const cand of rows) {
        if (!discovered.has(cand.mint)) {
          discovered.set(cand.mint, { ...cand, tier: sweep.tier });
          newMints.push(cand.mint);
          added++;
        } else {
          const prev = discovered.get(cand.mint);
          if (!prev.coingeckoCoinId && cand.coingeckoCoinId) prev.coingeckoCoinId = cand.coingeckoCoinId;
          if (!prev.symbol && cand.symbol) prev.symbol = cand.symbol;
          if (!prev.name && cand.name) prev.name = cand.name;
        }
      }
      funnel.sweepsRun.push({ name: sweep.name, tier: sweep.tier, status: res.status, poolsReturned: rows.length, newMints: added });
      log(`sweep ${sweep.name}: status=${res.status} pools=${rows.length} newMints=${added}${res.error ? ` err=${res.error}` : ''}`);
    }
    funnel.discoveredMints = discovered.size;
    if (newMints.length === 0) return;

    // Pre-filter via CoinGecko /onchain/networks/solana/tokens/multi/{addresses} (30 per request)
    // to eliminate tokens with deep total liquidity across other pools BEFORE spending Jupiter budget!
    const thinMints = [];
    for (let i = 0; i < newMints.length; i += 30) {
      const batch = newMints.slice(i, i + 30);
      const multiRes = await cgGet(`/onchain/networks/solana/tokens/multi/${batch.join(',')}`);
      const parsed = multiRes.status === 200 ? parseMultiTokens(multiRes.wire) : new Map();
      funnel.totalReserveChecked += batch.length;
      for (const mint of batch) {
        const info = parsed.get(mint);
        const totalRes = info?.totalReserveUsd ?? null;
        if (info) {
          multiMetaCache.set(mint, info);
          const d = discovered.get(mint);
          if (!d.coingeckoCoinId && info.coingeckoCoinId) d.coingeckoCoinId = info.coingeckoCoinId;
          if (!d.symbol && info.symbol) d.symbol = info.symbol;
          if (!d.name && info.name) d.name = info.name;
        }
        if (totalRes === null) {
          funnel.totalReserveRejected.missing++;
          continue;
        }
        if (compare(totalRes, TOTAL_RESERVE_MIN_USD) < 0) {
          funnel.totalReserveRejected.belowMin++;
          continue;
        }
        if (compare(totalRes, TOTAL_RESERVE_MAX_USD) > 0) {
          funnel.totalReserveRejected.aboveMax++;
          continue;
        }
        thinMints.push(mint);
      }
      log(`multi-token filter batch=${batch.length}: status=${multiRes.status} passedThinBand=${thinMints.length}`);
    }
    if (thinMints.length === 0) return;

    // Dual-RPC screen all thin-band mints (byte-for-byte across both proof/rig.json endpoints)
    const rpcMap = await dualRpcReadMints(thinMints);
    funnel.onChainChecked += thinMints.length;
    const cleanMints = [];
    for (const mint of thinMints) {
      const chain = rpcMap.get(mint);
      onChainCache.set(mint, chain);
      if (!chain.eligible) {
        if (chain.freezeAuthority !== null) funnel.onChainRejected.freezeAuthority++;
        else if (chain.hasTransferHook || chain.hasTransferFee) funnel.onChainRejected.transferHookOrFee++;
        else funnel.onChainRejected.otherExtensionOrProgram++;
        if (funnel.rejectedSamples.length < 25) {
          funnel.rejectedSamples.push({
            mint,
            symbol: discovered.get(mint)?.symbol ?? null,
            stage: 'onChain',
            reasons: chain.rejectionReasons,
          });
        }
      } else {
        cleanMints.push(mint);
      }
    }
    log(`on-chain dual-RPC filter: checked=${thinMints.length} eligible=${cleanMints.length}`);

    // Sort eligible thin mints: CoinGecko-listed, revoked mintAuthority, classic SPL, CPMM DEX,
    // mature pool (>= 7 days), total_reserve_in_usd closest to $2,350 bullseye
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const refNow = now();
    cleanMints.sort((a, b) => {
      const da = discovered.get(a);
      const db = discovered.get(b);
      const ca = onChainCache.get(a);
      const cb = onChainCache.get(b);
      const ma = multiMetaCache.get(a);
      const mb = multiMetaCache.get(b);
      const mature = (d) => {
        const ts = d.discoveredPool.createdAt ? Date.parse(d.discoveredPool.createdAt) : NaN;
        return Number.isFinite(ts) && refNow - ts >= sevenDaysMs;
      };
      const score = (d, c) =>
        (d.coingeckoCoinId ? 16 : 0) +
        (c.mintAuthority === null ? 8 : 0) +
        (c.tokenProgram === TOKEN_PROGRAM_ID ? 4 : 0) +
        (CPMM_DEX_HINTS.has(d.discoveredPool.dex) ? 2 : 0) +
        (mature(d) ? 1 : 0);
      const diff = score(db, cb) - score(da, ca);
      if (diff !== 0) return diff;
      const distA = abs(subtract(ma?.totalReserveUsd ?? '0', TOTAL_RESERVE_BULLSEYE_USD));
      const distB = abs(subtract(mb?.totalReserveUsd ?? '0', TOTAL_RESERVE_BULLSEYE_USD));
      const distCmp = compare(distA, distB);
      if (distCmp !== 0) return distCmp;
      return compare(db.discoveredPool.volume24hUsd, da.discoveredPool.volume24hUsd);
    });

    // Probe Jupiter at 25 USDC (reserve headroom of 6 calls for rehearsal+tranche quotes on final top 3)
    const reserveHeadroom = 6;
    for (const mint of cleanMints) {
      if (jupiterQualified.size >= targetVerifiedPool) break;
      if (funnel.jupiterBuyProbed >= maxBuyQuoteProbes) break;
      if (jupBudget.remainingRequests < reserveHeadroom + 2) break;

      funnel.jupiterBuyProbed++;
      const totalRes = multiMetaCache.get(mint)?.totalReserveUsd ?? '?';
      const buyRes = await jupQuote({
        inputMint: USDC_MINT,
        outputMint: mint,
        amountRaw: DEMO_SIZE_USDC_RAW,
        slippageBps: 500,
      });
      const buySummary = buyRes.status === 200 ? summarizeJupiterQuote(buyRes.wire, '25') : null;
      if (!buySummary || !buySummary.priceImpactPct) {
        funnel.jupiterRejected.noQuote++;
        continue;
      }
      const impact = parseJupiterImpact(buySummary.priceImpactPct);
      if (compare(impact.rawFraction, '0') < 0) {
        funnel.jupiterRejected.negativeImpact++;
        continue;
      }
      if (!impact.inTargetBand) {
        if (compare(impact.rawFraction, '0.015') < 0) funnel.jupiterRejected.impactBelowMin++;
        else funnel.jupiterRejected.impactAboveMax++;
        log(`miss ${discovered.get(mint)?.symbol ?? mint} (totRes=$${totalRes}): buyImpact=${impact.percent}%`);
        if (funnel.rejectedSamples.length < 25) {
          funnel.rejectedSamples.push({
            mint,
            symbol: discovered.get(mint)?.symbol ?? null,
            stage: 'jupiterBuyImpact',
            reasons: [`25 USDC buy impact ${impact.percent}% outside 1.5%..3.0% (totalReserveUsd=$${totalRes})`],
          });
        }
        continue;
      }

      // Immediate bidirectional sanity check: reverse sell back to USDC
      const sellRes = await jupQuote({
        inputMint: mint,
        outputMint: USDC_MINT,
        amountRaw: buySummary.outAmountRaw,
        slippageBps: 500,
      });
      const sellSummary = sellRes.status === 200 ? summarizeJupiterQuote(sellRes.wire) : null;
      if (!sellSummary || !sellSummary.outAmountRaw) {
        funnel.jupiterRejected.roundTripFailedOrLow++;
        continue;
      }
      const roundTripRecoveryPct = quantize(
        divide(multiply(sellSummary.outAmountRaw, '100'), DEMO_SIZE_USDC_RAW, { places: 6, rounding: 'halfEven' }),
        { places: 2, rounding: 'halfEven' },
      );
      if (compare(roundTripRecoveryPct, '75') < 0) {
        funnel.jupiterRejected.roundTripFailedOrLow++;
        if (funnel.rejectedSamples.length < 25) {
          funnel.rejectedSamples.push({
            mint,
            symbol: discovered.get(mint)?.symbol ?? null,
            stage: 'jupiterRoundTrip',
            reasons: [`round-trip recovery ${roundTripRecoveryPct}% below 75%`],
          });
        }
        continue;
      }

      jupiterQualified.set(mint, {
        discovered: discovered.get(mint),
        onChain: onChainCache.get(mint),
        jupiter: {
          priceImpactUnit: 'decimal fraction (0.02 = 2.0%)',
          demoBuy: buySummary,
          demoSellRoundTrip: sellSummary,
          rehearsalBuy: null,
          trancheSellOneThird: null,
          roundTripRecoveryPct,
        },
      });
      log(`HIT ${discovered.get(mint)?.symbol ?? mint} (totRes=$${totalRes}): buyImpact=${impact.percent}% sellImpact=${sellSummary.impactPercent}% recovery=${roundTripRecoveryPct}%`);
    }
  }

  // Run listed sweeps first, then fallback onchain sweeps only if fewer than 4 hits found
  const listedSweeps = sweeps.filter((s) => s.tier === 'listed');
  const fallbackSweeps = sweeps.filter((s) => s.tier !== 'listed');
  await processSweepBatch(listedSweeps);
  if (jupiterQualified.size < 4 && fallbackSweeps.length > 0) {
    log(`listed sweeps yielded ${jupiterQualified.size} hits; running fallback onchain sweeps`);
    await processSweepBatch(fallbackSweeps);
  }

  // Phase 4: Full CoinGecko pool & token info verification for all Jupiter-qualified hits
  const hitMints = [...jupiterQualified.keys()];
  const simplePrices = {};
  const onchainPrices = {};
  if (hitMints.length > 0) {
    const sp = await cgGet('/simple/token_price/solana', {
      contract_addresses: hitMints.join(','),
      vs_currencies: 'usd',
      include_last_updated_at: 'true',
      precision: 'full',
    });
    if (sp.status === 200 && sp.wire && typeof sp.wire === 'object') {
      for (const mint of hitMints) {
        const entry = sp.wire[mint] ?? sp.wire[mint.toLowerCase()];
        if (entry?.usd != null) simplePrices[mint] = expandUnsignedDecimal(String(entry.usd));
      }
    }
    const op = await cgGet(`/onchain/simple/networks/solana/token_price/${hitMints.join(',')}`);
    const tokenPricesMap = op.wire?.data?.attributes?.token_prices;
    if (op.status === 200 && tokenPricesMap && typeof tokenPricesMap === 'object') {
      for (const mint of hitMints) {
        if (tokenPricesMap[mint] != null) onchainPrices[mint] = expandUnsignedDecimal(String(tokenPricesMap[mint]));
      }
    }
  }

  const enriched = [];
  for (const mint of hitMints) {
    const entry = jupiterQualified.get(mint);
    const poolsRes = await cgGet(`/onchain/networks/solana/tokens/${mint}/pools`, { page: '1' });
    const pools = poolsRes.status === 200 ? parseTokenPools(poolsRes.wire, mint) : [];
    const infoRes = await cgGet(`/onchain/networks/solana/tokens/${mint}/info`);
    const infoAttrs = infoRes.status === 200 ? (infoRes.wire?.data?.attributes ?? {}) : {};
    funnel.cgPoolVerified++;

    const primaryPool = pools[0] ?? null;
    let totalReserveUsd = '0';
    let totalVolume24hUsd = '0';
    for (const p of pools) {
      totalReserveUsd = quantize(add(totalReserveUsd, p.reserveUsd), { places: 4, rounding: 'halfEven' });
      totalVolume24hUsd = quantize(add(totalVolume24hUsd, p.volume24hUsd), { places: 4, rounding: 'halfEven' });
    }

    const riskModel = computeRiskProjection({ mint, pools });
    const symbol = (typeof infoAttrs.symbol === 'string' && infoAttrs.symbol) || entry.discovered.symbol || mint.slice(0, 6);
    const name = (typeof infoAttrs.name === 'string' && infoAttrs.name) || entry.discovered.name || symbol;
    const coinId = (typeof infoAttrs.coingecko_coin_id === 'string' && infoAttrs.coingecko_coin_id)
      || entry.discovered.coingeckoCoinId
      || null;

    enriched.push({
      mint,
      symbol,
      name,
      decimals: entry.onChain.decimals,
      coingecko: {
        network: 'solana',
        coinId,
        simplePriceUsd: simplePrices[mint] ?? null,
        onchainPriceUsd: onchainPrices[mint] ?? null,
        primaryPool,
        poolCount: pools.length,
        totalReserveUsd,
        totalVolume24hUsd,
        pools: pools.slice(0, 5),
        tokenInfo: {
          gtScore: optionalUnsignedDecimal(infoAttrs.gt_score),
          gtVerified: typeof infoAttrs.gt_verified === 'boolean' ? infoAttrs.gt_verified : null,
          holdersCount: infoAttrs.holders?.count != null ? Number(infoAttrs.holders.count) : null,
          isHoneypot: infoAttrs.is_honeypot ?? null,
          mintAuthorityReported: infoAttrs.mint_authority ?? null,
          freezeAuthorityReported: infoAttrs.freeze_authority ?? null,
        },
      },
      cmc: {
        served: false,
        id: null,
        slug: null,
        symbol: null,
        name: null,
        priceUsd: null,
        volume24hUsd: null,
        marketCapUsd: null,
        dexPoolsFound: null,
        lookupMethod: cmcApiKey ? 'pending' : 'skipped-no-key',
      },
      jupiter: entry.jupiter,
      onChain: entry.onChain,
      riskModel,
    });
  }

  // Phase 5: CoinMarketCap coverage check for enriched candidates (strictly <= 20 credits total!)
  let cmcCreditsBefore = null;
  let cmcCreditsAfter = null;
  if (cmcApiKey && enriched.length > 0) {
    const keyStart = await cmcGet('/v1/key/info', {}, 0);
    if (keyStart.status === 200) {
      const used = keyStart.wire?.data?.usage?.current_month?.credits_used;
      cmcCreditsBefore = used != null ? Number(used) : null;
    }

    const foundIds = new Map();
    for (const item of enriched) {
      if (cmcBudget.remainingCredits < 2) break;
      funnel.cmcChecked++;
      const info = await cmcGet('/v2/cryptocurrency/info', { address: item.mint }, 1);
      if (info.status === 200 && info.wire?.data && typeof info.wire.data === 'object') {
        const rows = Object.values(info.wire.data);
        const match = rows.find((row) => cmcInfoMatchesSolanaMint(row, item.mint));
        if (match && match.id != null) {
          const cmcId = Number(match.id);
          foundIds.set(item.mint, cmcId);
          item.cmc = {
            served: true,
            id: cmcId,
            slug: typeof match.slug === 'string' ? match.slug : null,
            symbol: typeof match.symbol === 'string' ? match.symbol : null,
            name: typeof match.name === 'string' ? match.name : null,
            priceUsd: null,
            volume24hUsd: null,
            marketCapUsd: null,
            dexPoolsFound: null,
            lookupMethod: '/v2/cryptocurrency/info',
          };
          continue;
        }
      }
      item.cmc.lookupMethod = '/v2/cryptocurrency/info (not listed)';
    }

    if (foundIds.size > 0 && cmcBudget.remainingCredits >= 1) {
      const idCsv = [...new Set(foundIds.values())].sort((a, b) => a - b).join(',');
      const qRes = await cmcGet('/v3/cryptocurrency/quotes/latest', { id: idCsv, convert: 'USD' }, 1);
      if (qRes.status === 200 && Array.isArray(qRes.wire?.data)) {
        const byId = new Map();
        for (const row of qRes.wire.data) byId.set(Number(row.id), row);
        for (const item of enriched) {
          if (!item.cmc.served || item.cmc.id == null) continue;
          const row = byId.get(item.cmc.id);
          const usd = Array.isArray(row?.quote)
            ? row.quote.find((q) => q.symbol === 'USD' || String(q.id) === '2781')
            : null;
          if (usd) {
            item.cmc.priceUsd = optionalUnsignedDecimal(usd.price);
            item.cmc.volume24hUsd = optionalUnsignedDecimal(usd.volume_24h);
            item.cmc.marketCapUsd = optionalUnsignedDecimal(usd.market_cap);
          }
        }
      }
    }

    const provisionalTop3 = rankCandidates(enriched).slice(0, 3);
    for (const topItem of provisionalTop3) {
      const original = enriched.find((e) => e.mint === topItem.mint);
      if (!original || original.cmc.served) continue;
      if (cmcBudget.remainingCredits < 1) break;
      const dexRes = await cmcGet('/v1/dex/token/pools', { platform: 'solana', address: original.mint, size: '5' }, 1);
      if (dexRes.status === 200 && Array.isArray(dexRes.wire?.data)) {
        original.cmc.dexPoolsFound = dexRes.wire.data.length;
        original.cmc.lookupMethod = '/v2/cryptocurrency/info (not listed); /v1/dex/token/pools checked';
      }
    }

    const keyEnd = await cmcGet('/v1/key/info', {}, 0);
    if (keyEnd.status === 200) {
      const used = keyEnd.wire?.data?.usage?.current_month?.credits_used;
      cmcCreditsAfter = used != null ? Number(used) : null;
    }
  }

  // Phase 6: Add rehearsal (10 USDC) + 1/3 tranche sell Jupiter quotes ONLY for the final top 3 winners
  const finalRankedPreExtra = rankCandidates(enriched).slice(0, 3);
  for (const winner of finalRankedPreExtra) {
    const original = enriched.find((e) => e.mint === winner.mint);
    if (!original) continue;
    if (jupBudget.remainingRequests >= 1) {
      const rehRes = await jupQuote({
        inputMint: USDC_MINT,
        outputMint: original.mint,
        amountRaw: REHEARSAL_SIZE_USDC_RAW,
        slippageBps: 500,
      });
      if (rehRes.status === 200) original.jupiter.rehearsalBuy = summarizeJupiterQuote(rehRes.wire, '10');
    }
    const trancheRaw = (BigInt(original.jupiter.demoBuy.outAmountRaw) / 3n).toString();
    if (BigInt(trancheRaw) > 0n && jupBudget.remainingRequests >= 1) {
      const trRes = await jupQuote({
        inputMint: original.mint,
        outputMint: USDC_MINT,
        amountRaw: trancheRaw,
        slippageBps: 500,
      });
      if (trRes.status === 200) original.jupiter.trancheSellOneThird = summarizeJupiterQuote(trRes.wire);
    }
  }

  for (const item of enriched) {
    const ev = evaluateCandidate(item);
    if (!ev.qualified && funnel.rejectedSamples.length < 30) {
      funnel.rejectedSamples.push({
        mint: item.mint,
        symbol: item.symbol,
        stage: 'postEnrichment',
        reasons: ev.failures,
      });
    }
  }

  const ranked = rankCandidates(enriched);

  const budgets = {
    coingecko: {
      maxRequests: BUDGETS.coingecko.maxRequests,
      requestsUsedThisRun: cgBudget.requests,
      cumulativeTaskRequests: (priorBudget.coingecko ?? 0) + cgBudget.requests,
      minGapMs: BUDGETS.coingecko.minGapMs,
    },
    cmc: {
      maxCredits: BUDGETS.cmc.maxCredits,
      creditsReportedThisRun: cmcBudget.credits,
      cumulativeTaskCredits: (priorBudget.cmcCredits ?? 0) + cmcBudget.credits,
      creditsMonthBefore: cmcCreditsBefore,
      creditsMonthAfter: cmcCreditsAfter,
      requestsUsedThisRun: cmcBudget.requests,
      minGapMs: BUDGETS.cmc.minGapMs,
    },
    jupiter: {
      maxRequests: BUDGETS.jupiter.maxRequests,
      requestsUsedThisRun: jupBudget.requests,
      cumulativeTaskRequests: (priorBudget.jupiter ?? 0) + jupBudget.requests,
      minGapMs: BUDGETS.jupiter.minGapMs,
    },
  };

  return buildProofDocument({
    readAtUtc: new Date(now()).toISOString(),
    rpcEndpoints,
    budgets,
    rankedCandidates: ranked,
    screenedSummary: funnel,
    secrets,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const coingeckoApiKey = process.env.COINGECKO_API_KEY?.trim();
  const cmcApiKey = process.env.CMC_API_KEY?.trim() || null;
  if (!coingeckoApiKey) {
    console.log('SKIP G-LT1 probe: COINGECKO_API_KEY is not set');
    process.exit(0);
  }
  const argNum = (flag, fallback) => {
    const idx = process.argv.indexOf(flag);
    if (idx < 0 || idx + 1 >= process.argv.length) return fallback;
    const n = Number(process.argv[idx + 1]);
    return Number.isInteger(n) && n >= 0 ? n : fallback;
  };
  const priorBudget = {
    coingecko: argNum('--prior-cg', 0),
    cmcCredits: argNum('--prior-cmc', 0),
    jupiter: argNum('--prior-jup', 0),
  };
  const rpcEndpoints = loadRigEndpoints(RIG_PATH);
  const { doc, serialized } = await run({
    coingeckoApiKey,
    cmcApiKey,
    rpcEndpoints,
    priorBudget,
  });
  assertNoSecrets(serialized, [coingeckoApiKey, cmcApiKey].filter(Boolean));
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(`${OUT_PATH}.new`, serialized, { mode: 0o644 });
  renameSync(`${OUT_PATH}.new`, OUT_PATH);
  const top = doc.recommended ? `${doc.recommended.symbol} (${doc.recommended.mint})` : 'none';
  console.log(
    `${doc.status} G-LT1 qualified=${doc.qualifiedCount}/3 recommended=${top} cg=${doc.budgets.coingecko.cumulativeTaskRequests}/80 cmcCredits=${doc.budgets.cmc.cumulativeTaskCredits}/20 jup=${doc.budgets.jupiter.cumulativeTaskRequests}/80 out=proof/gates/lt1.json`,
  );
}
