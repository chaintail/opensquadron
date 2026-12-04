#!/usr/bin/env node
/**
 * Live proof runner for every CoinMarketCap endpoint enabled by proof/gates/m1.json
 * and called by packages/market/src/cmc/index.ts.
 *
 * Usage:
 *   set -a; . /path/to/cmc.env; set +a
 *   node scripts/cmc-proof.mjs [--gate proof/gates/m1.json] [--out proof/cut2/cmc-proof.txt]
 *
 * The API key is read only from CMC_API_KEY in the environment, sent exclusively in
 * the X-CMC_PRO_API_KEY header, and printed only as its first 4 characters plus asterisks.
 * Requests are spaced at least 1.5 s apart.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOST = 'https://pro-api.coinmarketcap.com';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const BONK_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
export const SOL_ID = '5426';
export const USDC_ID = '3408';
export const BONK_ID = '23095';
export const DEX_SLUGS = 'raydium,orca,meteora';
export const FALLBACK_PAIR = '58iQRQbAKgPU2ADzRLS4QJxBS2RsdUTEd567dPpMcLHe';
export const MIN_GAP_MS = 1500;
export const DEFAULT_GAP_MS = 1600;
export const TIMEOUT_MS = 20_000;
export const BODY_PREVIEW_CHARS = 400;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_GATE = resolve(ROOT, 'proof/gates/m1.json');

const MAP_PATH = '/v1/cryptocurrency/map';
const INFO_PATH = '/v2/cryptocurrency/info';
const GLOBAL_PATH = '/v1/global-metrics/quotes/latest';
const FEAR_PATH = '/v3/fear-and-greed/latest';
const SPOTS_PATH = '/v4/dex/spot-pairs/latest';
const PAIRS_PATH = '/v4/dex/pairs/quotes/latest';
const QUOTES_PATHS = [
  '/v3/cryptocurrency/quotes/latest',
  '/v2/cryptocurrency/quotes/latest',
  '/v1/cryptocurrency/quotes/latest',
];
const EXCLUDED_PATHS = new Set([
  '/v4/dex/pairs/ohlcv/latest',
  '/v1/dex/token-liquidity/query',
]);
const SUPPORTED_PATHS = new Set([
  MAP_PATH,
  INFO_PATH,
  GLOBAL_PATH,
  FEAR_PATH,
  SPOTS_PATH,
  PAIRS_PATH,
  ...QUOTES_PATHS,
]);

/** Return the first 4 characters followed by asterisks. Reject short or multiline values. */
export function redactKey(apiKey) {
  const trimmed = String(apiKey ?? '').trim();
  if (trimmed.length < 8 || /[\r\n]/.test(trimmed)) {
    throw new Error('CMC_API_KEY must be a single-line key of at least 8 characters');
  }
  return `${trimmed.slice(0, 4)}${'*'.repeat(trimmed.length - 4)}`;
}

/** Ensure the raw API key never appears in printed output. */
export function sanitize(text, apiKey, redacted) {
  return apiKey ? String(text).replaceAll(apiKey, redacted) : String(text);
}

/** Build the wire URL and path+query with sorted parameter names, matching the CMC adapter. */
export function buildRequestTarget(path, query = {}) {
  const url = new URL(HOST + path);
  for (const [key, value] of Object.entries(query).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    url.searchParams.set(key, value);
  }
  return { url, pathWithQuery: `${url.pathname}${url.search}` };
}

/** Read status.credit_count and status.error_code from a CoinMarketCap JSON body. */
export function parseStatusBlock(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { credits: null, errorCode: null };
  }
  const status = parsed.status;
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    return { credits: null, errorCode: null };
  }
  const credits = Number.isInteger(status.credit_count) && status.credit_count >= 0 ? status.credit_count : null;
  const rawCode = status.error_code;
  const errorCode = Number.isInteger(rawCode) ? rawCode : (typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : null);
  return { credits, errorCode };
}

/** Extract the first Solana pool contract_address from a /v4/dex/spot-pairs/latest response. */
export function firstSolanaPair(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) return null;
  for (const row of parsed.data) {
    if (
      row &&
      typeof row === 'object' &&
      typeof row.contract_address === 'string' &&
      /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.contract_address) &&
      typeof row.network_slug === 'string' &&
      row.network_slug.toLowerCase() === 'solana'
    ) {
      return row.contract_address;
    }
  }
  return null;
}

/** Parse proof/gates/m1.json using the same rules as packages/market/src/cmc/index.ts. */
export function allowedPathsFromGate(gate) {
  if (!gate || typeof gate !== 'object' || Array.isArray(gate) || gate.gate !== 'G-M1' || !Array.isArray(gate.endpoints)) {
    throw new Error('Expected a G-M1 gate document with an endpoints array');
  }
  const allowed = new Set();
  for (const entry of gate.endpoints) {
    if (!entry || typeof entry !== 'object') continue;
    const path = entry.path;
    if (typeof path === 'string' && entry.status === 200 && SUPPORTED_PATHS.has(path) && !EXCLUDED_PATHS.has(path)) {
      allowed.add(path);
    }
  }
  return allowed;
}

/** Ordered list of CoinMarketCap calls matching packages/market/src/cmc/index.ts under the gate. */
export function buildEndpointPlan(allowed) {
  const plan = [];
  if (allowed.has(INFO_PATH)) {
    plan.push({
      method: 'GET',
      path: INFO_PATH,
      query: () => ({ address: USDC_MINT }),
    });
  }
  if (allowed.has(MAP_PATH)) {
    plan.push({
      method: 'GET',
      path: MAP_PATH,
      query: () => ({ aux: 'platform', limit: '100', start: '1' }),
    });
  }
  const quotePath = QUOTES_PATHS.find((p) => allowed.has(p));
  if (quotePath) {
    plan.push({
      method: 'GET',
      path: quotePath,
      query: () => ({ convert: 'USD', id: [BONK_ID, USDC_ID, SOL_ID].sort().join(',') }),
    });
  }
  if (allowed.has(GLOBAL_PATH)) {
    plan.push({
      method: 'GET',
      path: GLOBAL_PATH,
      query: () => ({ convert: 'USD' }),
    });
  }
  if (allowed.has(FEAR_PATH)) {
    plan.push({
      method: 'GET',
      path: FEAR_PATH,
      query: () => ({}),
    });
  }
  if (allowed.has(SPOTS_PATH)) {
    plan.push({
      method: 'GET',
      path: SPOTS_PATH,
      query: () => ({
        base_asset_contract_address: SOL_MINT,
        convert_id: '2781',
        dex_slug: DEX_SLUGS,
        limit: '100',
        network_slug: 'solana',
      }),
    });
  }
  if (allowed.has(PAIRS_PATH)) {
    plan.push({
      method: 'GET',
      path: PAIRS_PATH,
      query: (state) => ({
        contract_address: state.discoveredPair ?? FALLBACK_PAIR,
        convert_id: '2781',
        network_slug: 'solana',
      }),
    });
  }
  return plan;
}

/** Format one endpoint call record in the required proof format. */
export function formatEntry(index, total, entry) {
  const creditsLabel = entry.credits === null ? 'unavailable' : String(entry.credits);
  return [
    `[${index}/${total}] ${entry.method} ${entry.pathWithQuery}`,
    `Key: ${entry.redactedKey}`,
    `HTTP Status: ${entry.status}`,
    `Credits Used: ${creditsLabel}`,
    `Body (first ${BODY_PREVIEW_CHARS} chars):`,
    entry.bodyPreview,
  ].join('\n');
}

/** Execute all enabled CoinMarketCap proof calls, returning structured results and formatted output. */
export async function runProof({
  apiKey,
  gate,
  gateLabel = 'proof/gates/m1.json',
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => new Date(),
  gapMs = DEFAULT_GAP_MS,
  timeoutMs = TIMEOUT_MS,
}) {
  const key = String(apiKey ?? '').trim();
  const redacted = redactKey(key);
  if (!Number.isSafeInteger(gapMs) || gapMs < MIN_GAP_MS) {
    throw new Error(`gapMs must be an integer >= ${MIN_GAP_MS}`);
  }
  const allowed = allowedPathsFromGate(gate);
  const plan = buildEndpointPlan(allowed);
  if (plan.length === 0) {
    throw new Error('No supported CoinMarketCap endpoints are enabled in the gate file');
  }

  const state = { discoveredPair: null };
  const results = [];
  const startedIso = now().toISOString();

  for (let i = 0; i < plan.length; i++) {
    if (i > 0) await sleep(gapMs);
    const step = plan[i];
    const { url, pathWithQuery } = buildRequestTarget(step.path, step.query(state));

    let status = 0;
    let rawBody = '';
    let parsed = null;
    try {
      const response = await fetchImpl(url, {
        method: step.method,
        headers: {
          accept: 'application/json',
          'X-CMC_PRO_API_KEY': key,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      rawBody = await response.text();
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        parsed = null;
      }
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error';
      rawBody = `Transport error: ${name}`;
    }

    if (step.path === SPOTS_PATH && status === 200) {
      const pair = firstSolanaPair(parsed);
      if (pair) state.discoveredPair = pair;
    }

    const { credits, errorCode } = parseStatusBlock(parsed);
    const bodyPreview = sanitize(rawBody, key, redacted).slice(0, BODY_PREVIEW_CHARS);
    const ok = status === 200 && errorCode === 0;
    results.push({
      method: step.method,
      path: step.path,
      pathWithQuery,
      redactedKey: redacted,
      status,
      credits,
      errorCode,
      ok,
      bodyPreview,
    });
  }

  const passedCount = results.filter((r) => r.ok).length;
  const totalCredits = results.reduce((sum, r) => sum + (r.credits ?? 0), 0);
  const allPassed = passedCount === results.length;

  const sections = [
    [
      'CoinMarketCap Live API Proof',
      `Timestamp: ${startedIso}`,
      `Host: ${HOST}`,
      `Gate: ${gateLabel}`,
      `Endpoints: ${results.length}`,
    ].join('\n'),
    ...results.map((entry, idx) => formatEntry(idx + 1, results.length, entry)),
    `Summary: ${allPassed ? 'PASS' : 'FAIL'} ${passedCount}/${results.length} endpoints returned HTTP 200 | Total credits used: ${totalCredits}`,
  ];

  return {
    ok: allPassed,
    passedCount,
    totalCount: results.length,
    totalCredits,
    results,
    output: `${sections.join('\n\n')}\n`,
  };
}

function parseCliArgs(argv) {
  let gatePath = process.env.CMC_GATE_FILE?.trim() || DEFAULT_GATE;
  let outPath = null;
  let gapMs = DEFAULT_GAP_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--gate' || arg === '--out' || arg === '--gap-ms') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--gate') gatePath = resolve(val);
      else if (arg === '--out') outPath = resolve(val);
      else gapMs = Number(val);
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { help: false, gatePath, outPath, gapMs };
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log('Usage: CMC_API_KEY=... node scripts/cmc-proof.mjs [--gate proof/gates/m1.json] [--out proof/cut2/cmc-proof.txt] [--gap-ms 1600]');
    process.exit(0);
  }
  const apiKey = process.env.CMC_API_KEY?.trim();
  if (!apiKey) {
    console.error('Error: CMC_API_KEY environment variable is required.');
    process.exit(1);
  }
  const gate = JSON.parse(readFileSync(cli.gatePath, 'utf8'));
  const relGate = relative(ROOT, cli.gatePath);
  const gateLabel = relGate && !relGate.startsWith('..') ? relGate : cli.gatePath;
  const run = await runProof({ apiKey, gate, gateLabel, gapMs: cli.gapMs });

  process.stdout.write(run.output);
  if (cli.outPath) {
    mkdirSync(dirname(cli.outPath), { recursive: true });
    writeFileSync(cli.outPath, run.output, 'utf8');
  }
  if (!run.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    const msg = error instanceof Error ? error.message : 'Unexpected failure';
    console.error(`FAIL cmc-proof: ${msg}`);
    process.exit(1);
  });
}
