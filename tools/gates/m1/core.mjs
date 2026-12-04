// G-M1 core: pure helpers for the CoinMarketCap tier gate. No network, no environment reads.
// Nothing here ever sees the API key: the probe adds it to the request header and records only
// the fields below.

export const HOST = 'https://pro-api.coinmarketcap.com';
export const MAX_CALLS = 60;
export const MIN_GAP_MS = 1500;

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Credits the provider reports for one response (status.credit_count), or null. */
export function creditCount(body) {
  const n = isObject(body) && isObject(body.status) ? body.status.credit_count : undefined;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Provider error text, trimmed. Provider messages never carry the key. */
export function errorText(body) {
  if (!isObject(body) || !isObject(body.status)) return null;
  const m = body.status.error_message;
  return typeof m === 'string' && m.length > 0 ? m.slice(0, 240) : null;
}

/** Field names of the first record in a response, to compare with a fixture. Names only. */
export function shapeOf(body) {
  const data = isObject(body) ? body.data : undefined;
  let node = data;
  const path = [];
  for (let depth = 0; depth < 3 && node !== undefined && node !== null; depth++) {
    if (Array.isArray(node)) { node = node[0]; path.push('[0]'); continue; }
    if (isObject(node)) {
      const keys = Object.keys(node);
      // A map keyed by ids or addresses: descend into the first value.
      if (keys.length > 0 && keys.every(k => isObject(node[k]) || Array.isArray(node[k])) && depth < 2 && keys.length < 12 && keys.some(k => /^[0-9A-Za-z]{1,60}$/.test(k) && /\d/.test(k))) {
        path.push('{' + 'key' + '}'); node = node[keys[0]]; continue;
      }
      return { at: path.join('') || 'data', fields: keys.sort().slice(0, 60) };
    }
    break;
  }
  return { at: path.join('') || 'data', fields: [] };
}

/** Plan facts from a /v1/key/info body. Only what the provider reports; nothing is inferred. */
export function planFrom(body) {
  const data = isObject(body) ? body.data : undefined;
  const plan = isObject(data) && isObject(data.plan) ? data.plan : {};
  const usage = isObject(data) && isObject(data.usage) ? data.usage : {};
  const pick = (o, k) => (o[k] === undefined ? null : o[k]);
  const month = isObject(usage.current_month) ? usage.current_month : {};
  const day = isObject(usage.current_day) ? usage.current_day : {};
  const minute = isObject(usage.current_minute) ? usage.current_minute : {};
  const expiryKeys = Object.keys(plan).filter(k => /expir|end|valid|until/i.test(k));
  return {
    planFields: Object.keys(plan).sort(),
    creditLimitMonthly: pick(plan, 'credit_limit_monthly'),
    creditLimitMonthlyReset: pick(plan, 'credit_limit_monthly_reset'),
    creditLimitMonthlyResetTimestamp: pick(plan, 'credit_limit_monthly_reset_timestamp'),
    rateLimitMinute: pick(plan, 'rate_limit_minute'),
    planExpiryFields: Object.fromEntries(expiryKeys.map(k => [k, plan[k]])),
    usage: {
      monthCreditsUsed: pick(month, 'credits_used'),
      monthCreditsLeft: pick(month, 'credits_left'),
      dayCreditsUsed: pick(day, 'credits_used'),
      minuteRequestsMade: pick(minute, 'requests_made'),
      minuteRequestsLeft: pick(minute, 'requests_left'),
    },
  };
}

/**
 * Summarise calls per path. The adapter reads one status per path, so a path is 200 only when its
 * first call, made for SOL (the reference asset), answered 200 and carried a provider error_code of 0.
 * Each call stays listed under `calls`.
 */
export function endpointsFrom(calls) {
  const byPath = new Map();
  for (const c of calls) {
    if (c.path === '/v1/key/info') continue;
    if (!byPath.has(c.path)) byPath.set(c.path, []);
    byPath.get(c.path).push(c);
  }
  return [...byPath].map(([path, list]) => {
    const first = list[0];
    const credits = list.map(c => c.credits).filter(n => n !== null);
    return {
      path,
      method: first.method,
      status: first.status,
      served: list.some(c => c.status === 200),
      creditsPerCall: credits.length ? Math.max(...credits) : null,
      subjects: list.map(c => ({ subject: c.subject, status: c.status, credits: c.credits, latencyMs: c.latencyMs, ...(c.error ? { error: c.error } : {}), ...(c.shape ? { shape: c.shape } : {}) })),
    };
  });
}

/** Spaced, capped request budget. The clock and the sleeper are injected for tests. */
export function createBudget({ max = MAX_CALLS, gapMs = MIN_GAP_MS, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  let used = 0;
  let last = -Infinity;
  return {
    get used() { return used; },
    get left() { return max - used; },
    async take() {
      if (used >= max) throw new Error(`call budget of ${max} spent`);
      const wait = last + gapMs - now();
      if (wait > 0) await sleep(wait);
      used++;
      last = now();
    },
  };
}

/** Gate document in the shape the adapters read: gate, endpoints[{path,status}], optional expiresAt. */
export function buildProof({ readAt, start, end, calls, planExpiresAt }) {
  const endpoints = endpointsFrom(calls);
  const byPath = Object.fromEntries(endpoints.map(e => [e.path, e]));
  const quotesOk = ['/v3/cryptocurrency/quotes/latest', '/v2/cryptocurrency/quotes/latest', '/v1/cryptocurrency/quotes/latest'].some(p => byPath[p]?.status === 200);
  const globalOk = byPath['/v1/global-metrics/quotes/latest']?.status === 200;
  const doc = {
    gate: 'G-M1',
    status: quotesOk && globalOk ? 'PASS' : 'FAIL',
    readAt,
    host: HOST,
    ...(planExpiresAt ? { expiresAt: planExpiresAt } : {}),
    plan: { ...planFrom(start), usageAfter: planFrom(end).usage },
    planExpiry: planExpiresAt ? { source: 'provider key info', expiresAt: planExpiresAt } : { source: 'not reported by /v1/key/info', note: 'expiresAt is omitted so the adapter does not treat the monthly credit reset as plan expiry' },
    endpoints: endpoints.map(e => ({ path: e.path, status: e.status, served: e.served, method: e.method, creditsPerCall: e.creditsPerCall, subjects: e.subjects })),
    servedPaths: endpoints.filter(e => e.status === 200).map(e => e.path),
    notServedPaths: endpoints.filter(e => e.status !== 200).map(e => ({ path: e.path, status: e.status })),
    calls: { total: calls.length, keyInfo: calls.filter(c => c.path === '/v1/key/info').length, creditsReported: calls.reduce((s, c) => s + (c.credits ?? 0), 0) },
  };
  return doc;
}

/**
 * Fold follow-up calls (a corrected second attempt for paths whose first answer was a parameter
 * error) into an existing proof document. First attempts stay listed; the path status becomes the
 * status of the second attempt's first call.
 */
export function applyFollowup(doc, newCalls, end) {
  const out = structuredClone(doc);
  const byPath = new Map();
  for (const c of newCalls) {
    if (c.path === '/v1/key/info') continue;
    if (!byPath.has(c.path)) byPath.set(c.path, []);
    byPath.get(c.path).push(c);
  }
  for (const e of out.endpoints) for (const s of e.subjects) s.attempt ??= 1;
  for (const [path, list] of byPath) {
    let e = out.endpoints.find(x => x.path === path);
    if (!e) { e = { path, status: 0, served: false, method: list[0].method, creditsPerCall: null, subjects: [] }; out.endpoints.push(e); }
    for (const c of list) e.subjects.push({ attempt: 2, subject: c.subject, status: c.status, credits: c.credits, latencyMs: c.latencyMs, ...(c.query ? { query: c.query } : {}), ...(c.error ? { error: c.error } : {}), ...(c.shape ? { shape: c.shape } : {}) });
    e.status = list[0].status;
    e.method = list[0].method;
    e.served = list.some(c => c.status === 200);
    const credits = e.subjects.map(s => s.credits).filter(n => n !== null && n !== undefined);
    e.creditsPerCall = credits.length ? Math.max(...credits) : null;
  }
  out.servedPaths = out.endpoints.filter(e => e.status === 200).map(e => e.path);
  out.notServedPaths = out.endpoints.filter(e => e.status !== 200).map(e => ({ path: e.path, status: e.status }));
  out.calls.total += newCalls.length;
  out.calls.keyInfo += newCalls.filter(c => c.path === '/v1/key/info').length;
  out.calls.creditsReported += newCalls.reduce((sum, c) => sum + (c.credits ?? 0), 0);
  if (end) out.plan.usageAfter = planFrom(end).usage;
  const quotesOk = ['/v3/cryptocurrency/quotes/latest', '/v2/cryptocurrency/quotes/latest', '/v1/cryptocurrency/quotes/latest'].some(p => out.endpoints.find(e => e.path === p)?.status === 200);
  out.status = quotesOk && out.endpoints.find(e => e.path === '/v1/global-metrics/quotes/latest')?.status === 200 ? 'PASS' : 'FAIL';
  return out;
}
