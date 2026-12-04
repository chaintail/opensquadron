// G-M1 probe: CoinMarketCap tier gate. Read-only GET and POST-for-read calls, one key from the environment.
//
//   set -a; . /home/claude/.secrets/opensquadron/cmc.env; set +a
//   node tools/gates/m1/probe.mjs --info                    key info only (one call)
//   node tools/gates/m1/probe.mjs --run [--raw-dir DIR]     every candidate once per subject, writes proof/gates/m1.json
//   node tools/gates/m1/probe.mjs --followup [--raw-dir DIR] one corrected second attempt for paths that answered a parameter error
//
// The key goes only into the X-CMC_PRO_API_KEY header. It is never printed, logged or written.
// Without CMC_API_KEY the script prints SKIP and makes no call. At most 60 requests per run, 1.5 s apart,
// no retry except one per path after a transport error or HTTP 429.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { HOST, applyFollowup, buildProof, createBudget, creditCount, errorText, planFrom, shapeOf } from './core.mjs';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../proof/gates/m1.json');
const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
// Stand-in long-tail mint (BONK). G-LT1 has not run, so this is a probe subject, not the demo token.
const TAIL = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const SUBJECTS = [['SOL', SOL], ['USDC', USDC], ['BONK', TAIL]];

// spot-pairs needs a dex id or slug besides the network; token-liquidity needs an interval.
const SPOT = mint => ({ network_slug: 'solana', dex_slug: 'raydium,orca,meteora', base_asset_contract_address: mint, convert_id: '2781', limit: '5' });
const LIQ = mint => ({ platform: 'solana', address: mint, interval: '1h', limit: '2', needLatest: 'true' });

const key = process.env.CMC_API_KEY?.trim();
const args = process.argv.slice(2);
if (!key) { console.log('SKIP G-M1 probe (no CMC_API_KEY)'); process.exit(0); }
if (!args.includes('--info') && !args.includes('--run') && !args.includes('--followup') && !args.includes('--ohlcv-retry')) { console.log('usage: probe.mjs --info | --run | --followup | --ohlcv-retry PAIR [--raw-dir DIR]'); process.exit(2); }
const rawDir = args.includes('--raw-dir') ? resolve(args[args.indexOf('--raw-dir') + 1]) : null;
if (rawDir) mkdirSync(rawDir, { recursive: true });

const budget = createBudget();
const calls = [];
let seq = 0;

async function call(path, subject, { query = {}, method = 'GET', body } = {}) {
  const url = new URL(HOST + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const headers = { accept: 'application/json', 'X-CMC_PRO_API_KEY': key };
  if (body) headers['content-type'] = 'application/json';
  for (let attempt = 0; attempt < 2; attempt++) {
    await budget.take();
    const started = performance.now();
    let status = 0, text = '', json = null, error = null;
    try {
      const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(20000) });
      status = r.status; text = await r.text();
      try { json = JSON.parse(text); } catch { /* not JSON */ }
    } catch (e) { error = 'transport: ' + (e?.name ?? 'error'); }
    const latencyMs = Math.round(performance.now() - started);
    const providerError = errorText(json);
    const entry = { path, method, subject, query: Object.keys(query).length ? query : undefined, status, credits: creditCount(json), latencyMs, ...(error || providerError ? { error: error ?? providerError } : {}), ...(status === 200 && json ? { shape: shapeOf(json) } : {}) };
    if (rawDir) writeFileSync(join(rawDir, `${String(++seq).padStart(2, '0')}-${path.replace(/\W+/g, '_')}-${subject}.json`), text);
    const retry = attempt === 0 && (status === 0 || status === 429);
    if (retry) { entry.error = (entry.error ?? '') + ' (retrying once)'; calls.push(entry); continue; }
    calls.push(entry);
    return { status, json, entry };
  }
}

const log = c => console.log(`${String(c.status).padStart(3)} ${c.method} ${c.path} [${c.subject}] credits=${c.credits ?? '-'} ${c.latencyMs}ms${c.error ? ' ' + c.error : ''}`);
const infoCall = async tag => { const r = await call('/v1/key/info', tag); log(r.entry); return r.json; };

if (args.includes('--ohlcv-retry')) {
  // One retry for the pair OHLCV path after an HTTP 500, with the network given by id (Solana is 16) and no conversion.
  const pair = args[args.indexOf('--ohlcv-retry') + 1];
  const doc = JSON.parse(readFileSync(OUT, 'utf8'));
  log((await call('/v4/dex/pairs/ohlcv/latest', 'first discovered pair', { query: { network_id: '16', contract_address: pair } })).entry);
  const next = applyFollowup(doc, calls, null);
  writeFileSync(OUT, JSON.stringify(next, null, 2) + '\n');
  console.log(`${next.status} G-M1 ohlcv-retry calls=${budget.used} served=${next.servedPaths.length}`);
  process.exit(0);
}

const start = await infoCall('start');
console.log(JSON.stringify(planFrom(start)));
if (args.includes('--info')) { console.log(`calls=${budget.used}`); process.exit(0); }


if (args.includes('--followup')) {
  const doc = JSON.parse(readFileSync(OUT, 'utf8'));
  const pairs = [];
  for (const [name, mint] of SUBJECTS) {
    const r = await call('/v4/dex/spot-pairs/latest', name, { query: SPOT(mint) });
    log(r.entry);
    for (const p of Array.isArray(r.json?.data) ? r.json.data : []) if (typeof p.contract_address === 'string' && pairs.length < 6) pairs.push(p.contract_address);
  }
  if (pairs.length) {
    log((await call('/v4/dex/pairs/quotes/latest', 'discovered pairs', { query: { network_slug: 'solana', contract_address: pairs.join(','), convert_id: '2781' } })).entry);
    log((await call('/v4/dex/pairs/ohlcv/latest', 'first discovered pair', { query: { network_slug: 'solana', contract_address: pairs[0], convert_id: '2781' } })).entry);
  } else console.log('no pair address discovered; pair quotes and OHLCV not probed');
  log((await call('/v1/dex/token-liquidity/query', 'SOL', { query: LIQ(SOL) })).entry);
  const end = await infoCall('end');
  const next = applyFollowup(doc, calls, end);
  writeFileSync(OUT, JSON.stringify(next, null, 2) + '\n');
  console.log(`${next.status} G-M1 followup calls=${budget.used} served=${next.servedPaths.length} wrote=${OUT}`);
  process.exit(0);
}

const dataOf = r => (r.json && r.json.data) ?? null;
const ids = {};

// Cryptocurrency endpoints. IDs come from the map answer: SOL 5426 and USDC 3408 are checked against it.
const map = await call('/v1/cryptocurrency/map', 'SOL,USDC,BONK', { query: { symbol: 'SOL,USDC,BONK', aux: 'platform', limit: '100' } });
log(map.entry);
for (const row of Array.isArray(dataOf(map)) ? dataOf(map) : []) {
  const a = row.platform?.token_address;
  if (row.id === 5426 && row.symbol === 'SOL') ids.SOL = 5426;
  if (a === USDC) ids.USDC = row.id;
  if (a === TAIL) ids.BONK = row.id;
}
ids.SOL ??= 5426; ids.USDC ??= 3408;
const idList = Object.values(ids).join(',');
console.log('ids', JSON.stringify(ids));
log((await call('/v2/cryptocurrency/info', 'SOL,USDC,BONK', { query: { address: [SOL, USDC, TAIL].join(',') } })).entry);
for (const v of ['v3', 'v2', 'v1']) log((await call(`/${v}/cryptocurrency/quotes/latest`, 'SOL,USDC,BONK', { query: { id: idList, convert: 'USD' } })).entry);
log((await call('/v1/global-metrics/quotes/latest', 'global', { query: { convert: 'USD' } })).entry);
log((await call('/v3/fear-and-greed/latest', 'global')).entry);

// DEX pair endpoints.
const pairs = [];
for (const [name, mint] of SUBJECTS) {
  const r = await call('/v4/dex/spot-pairs/latest', name, { query: SPOT(mint) });
  log(r.entry);
  for (const p of Array.isArray(dataOf(r)) ? dataOf(r) : []) if (typeof p.contract_address === 'string' && pairs.length < 6) pairs.push(p.contract_address);
}
if (pairs.length) {
  log((await call('/v4/dex/pairs/quotes/latest', 'discovered pairs', { query: { network_slug: 'solana', contract_address: pairs.join(','), convert_id: '2781' } })).entry);
  log((await call('/v4/dex/pairs/ohlcv/latest', 'first discovered pair', { query: { network_slug: 'solana', contract_address: pairs[0], convert_id: '2781' } })).entry);
} else console.log('no pair address discovered; pair quotes and OHLCV not probed');

// DEX token endpoints: pools, liquidity, security, holders.
for (const [name, mint] of SUBJECTS) {
  log((await call('/v1/dex/token/pools', name, { query: { platform: 'solana', address: mint, size: '5' } })).entry);
  log((await call('/v1/dex/token-liquidity/query', name, { query: LIQ(mint) })).entry);
  log((await call('/v1/dex/security/detail', name, { query: { platformName: 'solana', address: mint } })).entry);
  log((await call('/v1/dex/holders/list', name, { method: 'POST', body: { tokenAddress: mint, platform: 'solana', tag: 'tag_all' } })).entry);
}
log((await call('/v1/dex/holders/count', 'BONK', { query: { platform: 'solana', tokenAddress: TAIL } })).entry);

const end = await infoCall('end');
const doc = buildProof({ readAt: new Date().toISOString(), start, end, calls });
writeFileSync(OUT, JSON.stringify(doc, null, 2) + '\n');
console.log(`${doc.status} G-M1 calls=${budget.used} credits=${doc.calls.creditsReported} served=${doc.servedPaths.length} wrote=${OUT}`);
