// G-D1 probe: squadron discovery for the rig key on each endpoint. Reads only: no key file is
// loaded and nothing is sent. Writes proof/gates/d1.json. Node 24, run from anywhere:
//
//   node tools/gates/d1/probe.mjs
//
// Endpoints: the two public mainnet endpoints from proof/rig.json. A keyed endpoint is measured
// only when OPENSQUADRON_KEYED_RPC_URL is set in the environment; the file records its host name
// and never the URL (which carries the key). Without it the keyed part is recorded as left.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SolanaRpc } from '@opensquadron/solana';
import { discoverSquadrons, createDiscoveryCache } from '@opensquadron/squads';
import { summarise, chooseOrder, burstCeiling } from './core.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'proof/gates/d1.json');
const rig = JSON.parse(readFileSync(resolve(ROOT, 'proof/rig.json'), 'utf8'));
const WALLET = rig.rig;
// The rig key is a member of the rig squadrons R1 and R2; the rehearsal squadron has other members.
const EXPECTED = rig.squadrons.filter(s => s.settings.members.some(([k]) => k === WALLET)).map(s => s.multisig).sort();
const RUNS = Number(process.env.D1_RUNS ?? 3);
const PAUSE_MS = Number(process.env.D1_PAUSE_MS ?? 4000);
const BURSTS = [5, 20, 60];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const targets = rig.endpoints.map(url => ({ url, keyed: false }));
if (process.env.OPENSQUADRON_KEYED_RPC_URL) targets.push({ url: process.env.OPENSQUADRON_KEYED_RPC_URL, keyed: true });

// A fetch that records every request: method(s), status, latency, body bytes, rate-limit headers.
function recordingFetch(log) {
  return async (url, init) => {
    const started = performance.now();
    const body = init?.body ? JSON.parse(init.body) : null;
    const methods = (Array.isArray(body) ? body : [body]).map(b => b?.method).filter(Boolean);
    const row = { methods, status: 0, ms: 0, bytes: 0, headers: {}, error: null };
    log.push(row);
    try {
      const response = await fetch(url, init);
      const text = await response.clone().text();
      row.status = response.status;
      row.bytes = text.length;
      for (const [k, v] of response.headers) if (/^(retry-after|x-ratelimit|ratelimit)/i.test(k)) row.headers[k] = v;
      if (!response.ok) row.error = `HTTP ${response.status} ${text.slice(0, 160).replace(/\s+/g, ' ')}`;
      else {
        try {
          const json = JSON.parse(text);
          const err = (Array.isArray(json) ? json : [json]).find(j => j?.error)?.error;
          if (err) row.error = `RPC ${JSON.stringify(err).slice(0, 160)}`;
        } catch { row.error = 'reply is not JSON'; }
      }
      return response;
    } catch (e) {
      row.error = `${e?.name ?? 'Error'}: ${e?.message ?? e}`.slice(0, 160);
      throw e;
    } finally {
      row.ms = Math.round(performance.now() - started);
    }
  };
}

function historyOver(call) {
  return {
    async signaturesFor(address, o) {
      const rows = await call('getSignaturesForAddress', [address, { limit: o.limit, ...(o.before ? { before: o.before } : {}) }]);
      return rows.map(r => ({ signature: r.signature, failed: r.err !== null }));
    },
    async accountKeys(signature) {
      const tx = await call('getTransaction', [signature, { encoding: 'json', maxSupportedTransactionVersion: 0 }]);
      if (!tx) return null;
      const loaded = tx.meta?.loadedAddresses;
      return [...tx.transaction.message.accountKeys.map(k => typeof k === 'string' ? k : k.pubkey), ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    },
  };
}

async function measureMethod(target, method) {
  const log = [];
  const f = recordingFetch(log);
  async function call(name, params) {
    const r = await f(target.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name, params }), signal: AbortSignal.timeout(30_000) });
    const json = await r.json();
    if (json.error) throw new Error(`${name}: ${JSON.stringify(json.error).slice(0, 160)}`);
    return json.result;
  }
  // retries: 0 so a refusal shows up as the refusal; one endpoint so the fallback never hides it.
  const rpc = new SolanaRpc([target.url], { fetch: f, retries: 0, timeoutMs: 30_000 });
  const gate = { gate: 'G-D1', status: 'pass', order: [method] };
  const started = performance.now();
  let found = [], error = null, requests = 0;
  try {
    const result = await discoverSquadrons({ rpc, history: historyOver(call), gate, cache: createDiscoveryCache() }, WALLET, { refresh: true });
    found = result.squadrons.map(s => s.multisig).sort();
    requests = result.attempts.reduce((n, a) => n + a.requests, 0);
    // A method that fails after finding something still returns it; the cut-off stays on record.
    error = result.attempts.find(a => a.status === 'error')?.error ?? null;
  } catch (e) {
    const a = e.attempts?.[0];
    error = a?.error ?? String(e.message ?? e).slice(0, 200);
    requests = a?.requests ?? 0;
    found = [];
  }
  const ms = Math.round(performance.now() - started);
  // The fetch log holds the cause the wrapper hid (a status or an RPC error body).
  const causes = [...new Set(log.map(r => r.error).filter(Boolean))];
  if (error && causes.length) error = causes[0];
  const statuses = {};
  for (const r of log) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  const headers = {};
  for (const r of log) Object.assign(headers, r.headers);
  const lat = log.map(r => r.ms).sort((a, b) => a - b);
  return {
    found, extra: found.filter(f => !EXPECTED.includes(f)), error, ms, requests: log.length, okRequests: statuses[200] ?? 0, statuses, causes, headers,
    slowestRequestMs: lat.at(-1) ?? null, bytes: log.reduce((n, r) => n + r.bytes, 0),
    byMethod: Object.fromEntries([...new Set(log.flatMap(r => r.methods))].map(m => [m, log.filter(r => r.methods.includes(m)).length])),
  };
}

async function burst(target, size) {
  const log = [];
  const f = recordingFetch(log);
  const started = performance.now();
  await Promise.all(Array.from({ length: size }, (_, i) => f(target.url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'getSlot', params: [] }), signal: AbortSignal.timeout(20_000),
  }).then(r => r.arrayBuffer()).catch(() => {})));
  const statuses = {};
  for (const r of log) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  const headers = {};
  for (const r of log) Object.assign(headers, r.headers);
  return {
    size, wallMs: Math.round(performance.now() - started), statuses, headers,
    limited: log.filter(r => r.status === 429 || /429|rate/i.test(r.error ?? '')).length,
    failed: log.filter(r => r.error && !(r.status === 429 || /429|rate/i.test(r.error))).length,
    sample: log.find(r => r.error)?.error ?? null,
  };
}

// A single getSlot gives the endpoint's idle latency, for scale.
async function idle(target) {
  const log = [];
  const f = recordingFetch(log);
  const times = [];
  for (let i = 0; i < 5; i++) {
    await f(target.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: [] }) }).then(r => r.arrayBuffer()).catch(() => {});
    times.push(log.at(-1).ms);
    await sleep(300);
  }
  return times.sort((a, b) => a - b)[2];
}

const result = {
  gate: 'G-D1', status: 'pass', task: 'G-D1', network: 'mainnet-beta',
  read_at_utc: new Date().toISOString(),
  wallet: WALLET, expected: EXPECTED, runsPerMethod: RUNS,
  note: 'Reads only. No key file loaded, nothing sent. Latency is wall time from this host to the endpoint.',
  measurements: {},
};
const per = {};
for (const target of targets) {
  const host = new URL(target.url).hostname;
  const m = { keyed: target.keyed, idleGetSlotMedianMs: await idle(target), methods: {}, bursts: [] };
  const summaries = {};
  for (const method of ['signature-history', 'member-offset']) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) { runs.push(await measureMethod(target, method)); await sleep(PAUSE_MS); }
    const s = summarise(runs, EXPECTED);
    summaries[method] = s;
    m.methods[method] = { ...s, runDetail: runs };
    console.error(`${host} ${method}: ${s.outcome} median ${s.medianMs}ms ${s.errors.join(' | ').slice(0, 120)}`);
  }
  await sleep(10_000);
  for (const size of BURSTS) {
    const b = await burst(target, size);
    m.bursts.push(b);
    console.error(`${host} burst ${size}: ${JSON.stringify(b.statuses)} ${b.wallMs}ms`);
    await sleep(12_000);
  }
  m.burstCeiling = burstCeiling(m.bursts);
  // Refusals on a shared public endpoint depend on traffic from the same address, so the number of
  // calls that went through before one is recorded per run and never turned into a limit.
  m.memberOffsetCallsBeforeRefusal = m.methods['member-offset'].runDetail.map(r => r.error ? r.okRequests : null);
  m.order = chooseOrder(summaries);
  result.measurements[host] = m;
  per[host] = { order: m.order, summaries };
}

// SQ-05 order: what the public endpoints agree on. A method that works on every public endpoint
// leads; per-endpoint entries then override where an endpoint differs.
const hosts = Object.keys(per);
const score = method => hosts.reduce((n, h) => n + ({ works: 0, partial: 1, error: 2 })[per[h].summaries[method].outcome], 0);
const median = method => hosts.reduce((n, h) => n + (per[h].summaries[method].medianMs ?? 1e9), 0);
result.order = ['signature-history', 'member-offset'].sort((a, b) => score(a) - score(b) || median(a) - median(b));
result.endpoints = {};
for (const h of hosts) {
  const entry = {};
  if (per[h].order.join() !== result.order.join()) entry.order = per[h].order;
  if (Object.keys(entry).length) result.endpoints[h] = entry;
}
result.keyed = process.env.OPENSQUADRON_KEYED_RPC_URL
  ? { status: 'measured', host: new URL(process.env.OPENSQUADRON_KEYED_RPC_URL).hostname }
  : { status: 'left', reason: 'No keyed endpoint exists yet. Run this probe with OPENSQUADRON_KEYED_RPC_URL set to measure it; its host is then added under measurements and any differing order under endpoints.' };

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ order: result.order, endpoints: result.endpoints, keyed: result.keyed }, null, 1));
