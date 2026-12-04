// G-M2 probe: which CoinGecko endpoints does the key serve, on which host. Read-only GETs. Node 24, no deps.
//
//   set -a; . /home/claude/.secrets/opensquadron/coingecko.env; set +a; node tools/gates/m2/probe.mjs
//
// The key is read from COINGECKO_API_KEY, sent only in a header, and never printed or written. Requests are
// spaced at least 1.5 s apart. Each endpoint is tried once, plus one retry only after a transport failure or
// a 429. The run stops at MAX_REQUESTS. The result goes to proof/gates/m2.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOSTS = {
  demo: { host: 'https://api.coingecko.com/api/v3', header: 'x-cg-demo-api-key' },
  pro: { host: 'https://pro-api.coingecko.com/api/v3', header: 'x-cg-pro-api-key' },
};
export const SOL = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../proof/gates/m2.json');
const MAX_REQUESTS = 40;
const SPACING_MS = 1600;

/** Candidate endpoints. `{pool}` is filled from the pools-by-token answer. `adapter` names the MarketData method that uses it. */
export const CANDIDATES = [
  { id: 'price-native', path: '/simple/price', query: { ids: 'solana', vs_currencies: 'usd', include_last_updated_at: 'true', precision: 'full' }, adapter: 'prices' },
  { id: 'price-by-mint', path: '/simple/token_price/solana', query: { contract_addresses: `${USDC},${BONK}`, vs_currencies: 'usd', include_last_updated_at: 'true', precision: 'full' }, adapter: 'prices' },
  { id: 'chart-native', path: '/coins/solana/market_chart', query: { vs_currency: 'usd', days: '1', precision: 'full' }, adapter: 'history' },
  { id: 'chart-by-mint', path: `/coins/solana/contract/${USDC}/market_chart`, template: '/coins/solana/contract/{mint}/market_chart', query: { vs_currency: 'usd', days: '1', precision: 'full' }, adapter: 'history' },
  { id: 'chart-by-mint-year', path: `/coins/solana/contract/${USDC}/market_chart`, template: '/coins/solana/contract/{mint}/market_chart', query: { vs_currency: 'usd', days: '365', precision: 'full' }, adapter: 'history' },
  { id: 'pools-by-token', path: `/onchain/networks/solana/tokens/${SOL}/pools`, template: '/onchain/networks/solana/tokens/{mint}/pools', query: { page: '1' }, adapter: 'pools' },
  { id: 'pools-by-token-longtail', path: `/onchain/networks/solana/tokens/${BONK}/pools`, template: '/onchain/networks/solana/tokens/{mint}/pools', query: { page: '1' }, adapter: 'pools' },
  { id: 'pool-detail', path: '/onchain/networks/solana/pools/{pool}', query: {}, adapter: null },
  { id: 'pool-trades', path: '/onchain/networks/solana/pools/{pool}/trades', query: {}, adapter: null },
  { id: 'pool-ohlcv-day', path: '/onchain/networks/solana/pools/{pool}/ohlcv/day', query: { limit: '7' }, adapter: null },
  { id: 'onchain-token', path: `/onchain/networks/solana/tokens/${BONK}`, template: '/onchain/networks/solana/tokens/{mint}', query: {}, adapter: null },
  { id: 'onchain-token-info', path: `/onchain/networks/solana/tokens/${BONK}/info`, template: '/onchain/networks/solana/tokens/{mint}/info', query: {}, adapter: null },
  { id: 'onchain-token-price', path: `/onchain/simple/networks/solana/token_price/${USDC},${BONK}`, template: '/onchain/simple/networks/solana/token_price/{mints}', query: {}, adapter: null },
  { id: 'coin-by-mint', path: `/coins/solana/contract/${USDC}`, template: '/coins/solana/contract/{mint}', query: {}, adapter: 'tokenInfo' },
  { id: 'coin-by-mint-longtail', path: `/coins/solana/contract/${BONK}`, template: '/coins/solana/contract/{mint}', query: {}, adapter: 'tokenInfo' },
];

/** Replace every occurrence of the secret in text. Used on anything that may be echoed by the provider. */
export function redact(text, secret) {
  return secret ? String(text).split(secret).join('[redacted]') : String(text);
}

/** Header names that describe limits or usage; values are public numbers. */
export function limitHeaders(headers) {
  const out = {};
  for (const [name, value] of headers) if (/ratelimit|rate-limit|credit|retry-after|x-cg-/i.test(name)) out[name] = value;
  return out;
}

/** Names (not values) of the top-level keys of a JSON body, and of data[0].attributes when present. */
export function shapeOf(json) {
  if (json === null || typeof json !== 'object') return undefined;
  const shape = { keys: Object.keys(json).slice(0, 12) };
  const first = Array.isArray(json.data) ? json.data[0] : json.data;
  if (first && typeof first === 'object' && first.attributes) shape.attributes = Object.keys(first.attributes).slice(0, 40);
  if (Array.isArray(json.data)) shape.rows = json.data.length;
  return shape;
}

/** Whitelist of the /key fields kept in the proof file. */
export function planFrom(key) {
  if (key === null || typeof key !== 'object') return undefined;
  const pick = {};
  for (const name of ['plan', 'rate_limit_request_per_minute', 'monthly_call_credit', 'current_total_monthly_calls', 'current_remaining_monthly_calls', 'api_key_expiry_date']) {
    if (name in key) pick[name] = key[name];
  }
  return pick;
}

const DEMO_NOTE = 'key_accepted is false when any call answers error 10010 (a Pro key on the demo host). /simple/price may still answer 200 there without checking the key (public cached path, about 20 ms), so a 200 on it alone does not show the key is accepted.';
export const DEMO_CHECKS = [
  { id: 'ping', path: '/ping', query: {} },
  { id: 'key', path: '/key', query: {} },
  { id: 'price-native', path: '/simple/price', query: { ids: 'solana', vs_currencies: 'usd' } },
  { id: 'pools-by-token', path: `/onchain/networks/solana/tokens/${SOL}/pools`, query: { page: '1' } },
];

/** One entry per path template (a reader may reject duplicate paths); status is 200 only when every sample answered 200. */
export function groupByPath(rows) {
  const byPath = new Map();
  for (const row of rows) {
    const { path, host, plan, adapter, ...sample } = row;
    if (!byPath.has(path)) byPath.set(path, { path, host, plan, adapter: adapter ?? null, samples: [] });
    byPath.get(path).samples.push(sample);
  }
  return [...byPath.values()].map((entry) => {
    const bad = entry.samples.find((x) => x.status !== 200);
    return { path: entry.path, host: entry.host, plan: entry.plan, status: bad ? bad.status : 200, adapter: entry.adapter, samples: entry.samples };
  });
}

export async function run({ apiKey, demoOnly = false, fetcher = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  if (!apiKey) throw new Error('COINGECKO_API_KEY is required');
  let requests = 0;
  let last = 0;
  const calls = [];
  async function call(planName, path, query) {
    const { host, header } = HOSTS[planName];
    const url = new URL(host + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (requests >= MAX_REQUESTS) throw new Error('request budget reached');
      const wait = last + SPACING_MS - now();
      if (wait > 0) await sleep(wait);
      requests++;
      last = now();
      const started = now();
      let status = 0, headers = new Headers(), json, text = '';
      try {
        const res = await fetcher(url, { method: 'GET', headers: { accept: 'application/json', [header]: apiKey }, signal: AbortSignal.timeout(20000), redirect: 'error' });
        status = res.status; headers = res.headers; text = await res.text();
        try { json = JSON.parse(text); } catch { /* not JSON */ }
      } catch (error) { text = `transport failure: ${error?.name ?? 'Error'}`; }
      const entry = { status, latency_ms: now() - started, headers: limitHeaders(headers), json, text: redact(text, apiKey) };
      calls.push({ plan: planName, path, status, latency_ms: entry.latency_ms });
      if (status !== 0 && status !== 429) return entry;
      if (attempt === 1) return entry;
      await sleep(5000);
    }
  }

  const result = { gate: 'G-M2', read_at_utc: new Date(now()).toISOString() };
  const demoRows = [];
  for (const c of DEMO_CHECKS) {
    const r = await call('demo', c.path, c.query);
    demoRows.push({ id: c.id, path: c.path.replace(SOL, '{mint}'), status: r.status, latency_ms: r.latency_ms,
      ...(r.status === 200 ? {} : { error_code: r.json?.status?.error_code ?? r.json?.error_code, error: redact(r.json?.status?.error_message ?? r.json?.error ?? r.text, apiKey).slice(0, 200) }) });
  }
  const demoPing = demoRows.find((r) => r.id === 'price-native');
  if (demoOnly) {
    result.plans = { demo: { host: HOSTS.demo.host, header: HOSTS.demo.header, checks: demoRows, key_accepted: !demoRows.some((r) => r.error_code === 10010), note: DEMO_NOTE } };
    result.requests = { total: requests, calls };
    return result;
  }
  const keyBefore = await call('pro', '/key', {});
  const before = planFrom(keyBefore.json);
  result.plans = {
    demo: { host: HOSTS.demo.host, header: HOSTS.demo.header, checks: demoRows, key_accepted: !demoRows.some((r) => r.error_code === 10010), note: DEMO_NOTE },
    pro: { host: HOSTS.pro.host, header: HOSTS.pro.header, key_path: '/key', key_status: keyBefore.status, ...(before ? { reported: before } : {}), serves_key: keyBefore.status === 200 },
  };
  const endpoints = [];
  let pool;
  if (keyBefore.status === 200) {
    for (const c of CANDIDATES) {
      if (c.path.includes('{pool}') && !pool) { endpoints.push({ id: c.id, path: c.path, host: HOSTS.pro.host, plan: 'pro', status: null, skipped: 'no pool address from pools-by-token' }); continue; }
      const path = c.path.replace('{pool}', pool ?? '');
      const r = await call('pro', path, c.query);
      const row = { id: c.id, path: c.template ?? c.path, host: HOSTS.pro.host, plan: 'pro', status: r.status, latency_ms: r.latency_ms, adapter: c.adapter, query: c.query };
      if (c.path.includes('{pool}')) row.pool_address = pool;
      if (Object.keys(r.headers).length) row.headers = r.headers;
      if (r.status === 200) { const shape = shapeOf(r.json); if (shape) row.shape = shape; }
      else row.error = redact(r.json?.status?.error_message ?? r.json?.error ?? r.text, apiKey).slice(0, 200);
      endpoints.push(row);
      if (c.id === 'pools-by-token' && r.status === 200) pool = r.json?.data?.[0]?.attributes?.address;
    }
    const keyAfter = await call('pro', '/key', {});
    const after = planFrom(keyAfter.json);
    if (before && after && typeof before.current_total_monthly_calls === 'number' && typeof after.current_total_monthly_calls === 'number') {
      result.credits = { before: before.current_total_monthly_calls, after: after.current_total_monthly_calls, used_by_this_run: after.current_total_monthly_calls - before.current_total_monthly_calls, note: 'counter delta across the pro-host calls of this run, including the two /key reads' };
    }
  }
  result.endpoints = groupByPath(endpoints);
  result.requests = { total: requests, calls: calls.map(({ plan, path, status, latency_ms }) => ({ plan, path: path.replace(/\/(?:[1-9A-HJ-NP-Za-km-z]{32,44})(?=\/|,|$)/g, '/{addr}'), status, latency_ms })) };
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const apiKey = process.env.COINGECKO_API_KEY?.trim();
  if (!apiKey) { console.log('SKIP G-M2 probe: COINGECKO_API_KEY is not set'); process.exit(0); }
  const demoOnly = process.argv.includes('--demo-only');
  let result = await run({ apiKey, demoOnly });
  if (demoOnly) {
    // Re-measure the demo host only and merge it into the existing result; the pro measurements stay as they were.
    const { readFileSync } = await import('node:fs');
    const previous = JSON.parse(readFileSync(OUT, 'utf8'));
    previous.plans.demo = result.plans.demo;
    previous.demo_remeasured_at_utc = result.read_at_utc;
    previous.requests.calls.push(...result.requests.calls.map(({ plan, path, status, latency_ms }) => ({ plan, path: path.replace(/\/(?:[1-9A-HJ-NP-Za-km-z]{32,44})(?=\/|,|$)/g, '/{addr}'), status, latency_ms })));
    previous.requests.total += result.requests.total;
    result = previous;
  }
  const text = JSON.stringify(result, null, 2) + '\n';
  if (text.includes(apiKey)) throw new Error('refusing to write: the key appears in the result');
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, text);
  const ok = result.endpoints.filter((e) => e.status === 200).length;
  console.log(`G-M2 probe: demo host ${result.plans.demo.checks.map((c) => c.status).join('/')}, pro host /key ${result.plans.pro.key_status}, ${ok}/${result.endpoints.length} endpoints 200, ${result.requests.total} requests, result in proof/gates/m2.json`);
}
