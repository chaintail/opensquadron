import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseWireTransaction } from '@opensquadron/squads';
import { ENDPOINTS, assertSame, hash, nativeInteger, stringify } from './core.mjs';

export { pause };

export function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = stringify(value);
  writeFileSync(`${path}.new`, bytes, { mode: 0o600 });
  renameSync(`${path}.new`, path);
  return hash(bytes);
}

function parseExactJson(text) {
  // Quote raw integer lamports fields before JSON.parse so exact decimal strings stay lossless.
  return JSON.parse(text.replace(/("lamports"\s*:\s*)([0-9]+)/g, '$1"$2"'));
}

export async function rpcRaw(endpoint, method, params = [], { retries = 6, timeoutMs = 25_000 } = {}) {
  const started = Date.now();
  let lastStatus = 0;
  for (let attempt = 0; attempt < retries; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    lastStatus = response.status;
    if ((response.status === 429 || response.status >= 500) && attempt < retries - 1) {
      await pause(Math.min(30_000, 1_000 * 2 ** attempt));
      continue;
    }
    const text = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        httpStatus: response.status,
        error: { message: `HTTP ${response.status}`, body: text.slice(0, 500) },
        latencyMs: Date.now() - started,
      };
    }
    const data = parseExactJson(text);
    if (data.error) {
      return {
        ok: false,
        httpStatus: response.status,
        error: data.error,
        latencyMs: Date.now() - started,
      };
    }
    return { ok: true, httpStatus: response.status, result: data.result, latencyMs: Date.now() - started };
  }
  return {
    ok: false,
    httpStatus: lastStatus,
    error: { message: `RPC rate limit or transient failure after ${retries} attempts for ${method}` },
    latencyMs: Date.now() - started,
  };
}

export async function rpc(endpoint, method, params = []) {
  const res = await rpcRaw(endpoint, method, params);
  if (!res.ok) {
    throw new Error(`RPC ${method} (${endpoint}): ${JSON.stringify(res.error)}`);
  }
  return res.result;
}

function normalizeAccount(account) {
  if (!account) return null;
  if (!Array.isArray(account.data) || account.data[1] !== 'base64') {
    throw new Error('Invalid RPC base64 account encoding');
  }
  return {
    owner: account.owner,
    lamports: String(nativeInteger(account.lamports)),
    executable: Boolean(account.executable),
    data: account.data[0],
  };
}

export async function verified(addresses, endpoints = ENDPOINTS) {
  const keys = addresses.map(String);
  const responses = await Promise.all(
    endpoints.map((ep) =>
      rpc(ep, 'getMultipleAccounts', [keys, { encoding: 'base64', commitment: 'finalized' }]),
    ),
  );
  const normalized = responses.map((r) => r.value.map(normalizeAccount));
  assertSame(normalized[0], normalized[1], `getMultipleAccounts(${keys.join(',')})`);
  return {
    accounts: normalized[0],
    slots: responses.map((r) => r.context.slot),
    endpoints,
  };
}

export async function verifiedRent(bytes, endpoints = ENDPOINTS) {
  const values = await Promise.all(
    endpoints.map((ep) =>
      rpc(ep, 'getMinimumBalanceForRentExemption', [bytes, { commitment: 'finalized' }]),
    ),
  );
  const normalized = values.map((v) => String(nativeInteger(v)));
  assertSame(normalized[0], normalized[1], `rent(${bytes})`);
  return normalized[0];
}

export async function finalizedTransaction(signature, encoding = 'json', endpoints = ENDPOINTS) {
  const results = await Promise.all(
    endpoints.map((ep) =>
      rpc(ep, 'getTransaction', [
        signature,
        { commitment: 'finalized', maxSupportedTransactionVersion: 0, encoding },
      ]),
    ),
  );
  if (!results[0] || !results[1]) return null;
  assertSame(results[0], results[1], `getTransaction(${signature},${encoding})`);
  return results[0];
}

const accountHash = (info) =>
  info
    ? createHash('sha256')
        .update(Buffer.from([1]))
        .update(Buffer.from(info.dataB64, 'base64'))
        .digest('hex')
    : createHash('sha256').update(Buffer.from([0])).digest('hex');

/**
 * Read-only adapter implementing `@opensquadron/contracts` `Rpc` and `@opensquadron/squads`
 * `HealthHistory` over the two permitted keyless public RPC endpoints.
 */
export function createSquadsReadClients(primary = ENDPOINTS[0], secondary = ENDPOINTS[1]) {
  const readConfig = (options = {}) => ({
    encoding: 'base64',
    commitment: options.commitment ?? 'finalized',
    ...(options.minContextSlot === undefined ? {} : { minContextSlot: options.minContextSlot }),
  });

  const toAccountInfo = (address, raw, slot) => ({
    address,
    owner: raw.owner,
    lamports: String(nativeInteger(raw.lamports)),
    executable: Boolean(raw.executable),
    dataB64: raw.data[0],
    slot,
  });

  async function fetchAccountsFrom(endpoint, addresses, options = {}) {
    const out = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const res = await rpc(endpoint, 'getMultipleAccounts', [chunk, readConfig(options)]);
      res.value.forEach((raw, j) => {
        out.push(raw ? toAccountInfo(chunk[j], raw, res.context.slot) : null);
      });
    }
    return out;
  }

  const readRpc = {
    endpoint: primary,
    async getAccounts(addresses, options = {}) {
      return fetchAccountsFrom(primary, addresses, options);
    },
    async getAccount(address, options = {}) {
      return (await fetchAccountsFrom(primary, [address], options))[0] ?? null;
    },
    async getProgramAccounts(programId, filters, options = {}) {
      const res = await rpc(primary, 'getProgramAccounts', [
        programId,
        {
          ...readConfig(options),
          withContext: true,
          filters: filters.map((f) =>
            'dataSize' in f ? f : { memcmp: { offset: f.memcmp.offset, bytes: f.memcmp.bytesB58 } },
          ),
        },
      ]);
      return res.value.map((row) => toAccountInfo(row.pubkey, row.account, res.context.slot));
    },
    async readVerified(addresses, options = {}) {
      const first = await fetchAccountsFrom(primary, addresses, options);
      const second = await fetchAccountsFrom(secondary, addresses, {
        ...options,
        minContextSlot: undefined,
      });
      const match = first.every((a, i) => accountHash(a) === accountHash(second[i] ?? null));
      return {
        accounts: first,
        read: {
          accounts: first.flatMap((a) =>
            a ? [{ address: a.address, dataHash: accountHash(a), slot: a.slot }] : [],
          ),
          endpoints: [primary, secondary],
          match,
        },
      };
    },
    async getLatestBlockhash() {
      throw new Error('Read-only client');
    },
    async simulate() {
      throw new Error('Read-only client');
    },
    async send() {
      throw new Error('Read-only client');
    },
    async getSignatureStatuses() {
      throw new Error('Read-only client');
    },
  };

  const makeHistory = (endpoint) => ({
    endpoint,
    async signaturesFor(address, limit) {
      const rows = await rpc(endpoint, 'getSignaturesForAddress', [
        address,
        { limit, commitment: 'finalized' },
      ]);
      return rows.map((row) => ({ signature: row.signature, failed: row.err !== null }));
    },
    async transaction(signature) {
      const tx = await rpc(endpoint, 'getTransaction', [
        signature,
        { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
      ]);
      if (!tx || !Array.isArray(tx.transaction) || tx.transaction[1] !== 'base64') return null;
      return parseWireTransaction(tx.transaction[0]);
    },
  });

  return {
    readRpc,
    primaryHistory: makeHistory(primary),
    secondaryHistory: makeHistory(secondary),
  };
}
