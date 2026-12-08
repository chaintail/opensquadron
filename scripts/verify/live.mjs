import { isDeepStrictEqual } from 'node:util';

export function createRpc(endpoint, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('RPC must use HTTP or HTTPS');
  let id = 0;
  return async (method, params) => {
    if (!['getSignatureStatuses', 'getTransaction'].includes(method)) throw new Error('verification is read-only');
    const requestId = ++id;
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
    if (!response.ok) {
      const failure = new Error(`${method}: HTTP ${response.status}`);
      failure.httpStatus = response.status;
      failure.retryAfter = response.headers?.get?.('retry-after') ?? null;
      throw failure;
    }
    const body = await response.json();
    if (body.jsonrpc !== '2.0' || body.id !== requestId || body.error || !Object.hasOwn(body, 'result')) {
      throw new Error(`${method}: invalid or failed JSON-RPC response`);
    }
    return body.result;
  };
}

export function checkTransaction(entry, status, tx) {
  if (!status || status.confirmationStatus !== 'finalized') throw new Error('signature is absent or not finalized');
  if (!tx || !tx.meta || !tx.transaction?.message) throw new Error('finalized transaction is unavailable');
  if (!Number.isSafeInteger(status.slot) || status.slot < 0 || tx.slot !== status.slot) throw new Error('transaction/status slot mismatch');
  if (tx.transaction.signatures?.[0] !== entry.signature) throw new Error('transaction signature mismatch');
  if (!isDeepStrictEqual(status.err, entry.expectedError) || !isDeepStrictEqual(tx.meta.err, entry.expectedError)) {
    throw new Error(`unexpected error state: expected ${JSON.stringify(entry.expectedError)}, status ${JSON.stringify(status.err)}, transaction ${JSON.stringify(tx.meta.err)}`);
  }
  const message = tx.transaction.message;
  if (!Array.isArray(message.accountKeys) || !Array.isArray(message.instructions)) throw new Error('malformed transaction message');
  const parsed = message.accountKeys.every(key => key && typeof key === 'object' && typeof key.signer === 'boolean');
  const keys = message.accountKeys.map(key => typeof key === 'string' ? key : key.pubkey);
  const signers = parsed ? message.accountKeys.filter(key => key.signer).map(key => key.pubkey) :
    keys.slice(0, Number.isInteger(message.header?.numRequiredSignatures) ? message.header.numRequiredSignatures : 0);
  if (!signers.includes(entry.signer)) throw new Error('expected signer did not sign');
  // JSON encoding lists ALT-loaded keys separately; jsonParsed normally includes
  // them in accountKeys. Both top-level and CPI instruction indices use this order.
  if (!parsed) keys.push(...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? []));
  const inner = tx.meta.innerInstructions ?? [];
  if (!Array.isArray(inner)) throw new Error('malformed inner instructions');
  const instructions = [...message.instructions, ...inner.flatMap(group => {
    if (!Array.isArray(group.instructions)) throw new Error('malformed inner instruction group');
    return group.instructions;
  })];
  const programs = instructions.map(ix => ix.programId ?? keys[ix.programIdIndex]);
  if (!programs.includes(entry.programId)) throw new Error('expected program was not invoked');
  if (entry.expectedErrorName) {
    const logs = tx.meta.logMessages;
    // Bind the Anchor error name to the expected program's active invocation.
    // Merely mentioning Unauthorized in a memo is not a refusal receipt.
    const stack = [];
    let found = false;
    for (const line of logs ?? []) {
      const invoke = /^Program (\S+) invoke \[\d+\]$/.exec(line);
      if (invoke) stack.push(invoke[1]);
      if (stack.at(-1) === entry.programId && line.includes(`Error Code: ${entry.expectedErrorName}.`)) found = true;
      if (/^Program \S+ (?:success|failed:)/.test(line)) stack.pop();
    }
    if (!found) throw new Error(`expected program error name absent: ${entry.expectedErrorName}`);
  }
  return { slot: tx.slot, error: tx.meta.err, programId: entry.programId, signer: entry.signer };
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
export const MAX_ATTEMPTS = 6;
export const MAX_STATUS_CHUNK = 256;
export const DEFAULT_STATUS_CHUNK = 20;
const isTimeout = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' || /aborted due to timeout/i.test(error?.message ?? '');

function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Retry-After: delta-seconds or an HTTP date; null when absent or unusable.
export function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

export async function verifyLive(entries, rpc, options = {}) {
  if (!entries.length) throw new Error('no annotated transaction signatures under proof/');
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const spacingMs = options.spacingMs ?? envMs('OSQ_VERIFY_RPC_SPACING_MS', 250);
  const budgetMs = options.budgetMs ?? envMs('OSQ_VERIFY_LIVE_BUDGET_MS', 15 * 60 * 1000);
  const start = now();
  const budgetError = () => new Error('rate limited: budget exhausted');
  const chunkSize = Math.min(MAX_STATUS_CHUNK, Math.max(1, Math.floor(options.statusChunk ?? envMs('OSQ_VERIFY_STATUS_CHUNK', DEFAULT_STATUS_CHUNK)) || DEFAULT_STATUS_CHUNK));
  const last = { status: null, transaction: null };
  async function pace(kind) {
    if (last[kind] !== null && spacingMs > 0) {
      const wait = last[kind] + spacingMs - now();
      if (wait > 0) await sleep(wait);
    }
  }

  // Read-only request with bounded retry on HTTP 429/503 only.
  async function request(method, params) {
    for (let attempt = 1; ; attempt++) {
      if (now() - start >= budgetMs) throw budgetError();
      try {
        return await rpc(method, params);
      } catch (error) {
        if (error?.httpStatus !== 429 && error?.httpStatus !== 503) throw error;
        if (attempt >= MAX_ATTEMPTS) throw new Error(`rate limited: HTTP ${error.httpStatus} after ${MAX_ATTEMPTS} attempts`);
        const wait = parseRetryAfter(error.retryAfter, now()) ?? BACKOFF_MS[attempt - 1];
        if (now() - start + wait >= budgetMs) throw budgetError();
        await sleep(wait);
      }
    }
  }

  // Cache RPC data by signature, but check every record's own assertions.
  const cache = new Map();
  const signatures = [...new Set(entries.map(entry => entry.signature))];
  // Returns nothing; every signature of the chunk ends up in the cache, and a
  // failure only ever affects the signatures of its own chunk.
  async function readStatuses(chunk, retried = false) {
    let statuses;
    try {
      await pace('status');
      let response;
      try { response = await request('getSignatureStatuses', [chunk, { searchTransactionHistory: true }]); } finally { last.status = now(); }
      if (!Array.isArray(response?.value) || response.value.length !== chunk.length) throw new Error('invalid signature status response');
      statuses = response.value;
    } catch (error) {
      if (isTimeout(error)) {
        if (chunk.length > 1) {
          const half = Math.ceil(chunk.length / 2);
          await readStatuses(chunk.slice(0, half));
          await readStatuses(chunk.slice(half));
          return;
        }
        if (!retried) return readStatuses(chunk, true);
      }
      for (const signature of chunk) cache.set(signature, { error: error.message });
      return;
    }
    for (const [index, signature] of chunk.entries()) {
      const status = statuses[index];
      if (!status || status.confirmationStatus !== 'finalized') { cache.set(signature, { error: 'signature is absent or not finalized' }); continue; }
      const params = [signature, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }];
      try {
        await pace('transaction');
        let tx;
        try {
          try { tx = await request('getTransaction', params); } finally { last.transaction = now(); }
        } catch (error) {
          if (!isTimeout(error)) throw error;
          await sleep(BACKOFF_MS[0]);
          try { tx = await request('getTransaction', params); } finally { last.transaction = now(); }
        }
        cache.set(signature, { status, tx });
      } catch (error) {
        cache.set(signature, { error: error.message });
      }
    }
  }
  for (let offset = 0; offset < signatures.length; offset += chunkSize) await readStatuses(signatures.slice(offset, offset + chunkSize));
  const results = [];
  for (const entry of entries) {
    const cached = cache.get(entry.signature);
    try {
      if (cached.error) throw new Error(cached.error);
      results.push({ location: entry.location, signature: entry.signature, status: 'PASS', ...checkTransaction(entry, cached.status, cached.tx) });
    } catch (error) {
      results.push({ location: entry.location, signature: entry.signature, status: 'FAIL', error: error.message });
    }
  }
  return results;
}
