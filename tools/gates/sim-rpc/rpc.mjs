import { writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ENDPOINTS, assertSame, stringify, hash, nativeInteger } from './core.mjs';

export { pause };

export function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = stringify(value);
  writeFileSync(`${path}.new`, bytes, { mode: 0o600 });
  renameSync(`${path}.new`, path);
  return hash(bytes);
}

export async function rpcRaw(endpoint, method, params = []) {
  for (let attempt = 0; attempt < 7; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 429 || response.status === 503 || response.status === 504) {
      await pause(Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    if (!response.ok) {
      throw new Error(`RPC HTTP ${response.status} ${method} ${new URL(endpoint).origin}`);
    }
    return await response.json();
  }
  throw new Error(`RPC rate limit ${method} ${new URL(endpoint).origin}`);
}

export async function rpc(endpoint, method, params = []) {
  const body = await rpcRaw(endpoint, method, params);
  if (body.error) {
    throw new Error(`RPC ${method} (${new URL(endpoint).origin}): ${JSON.stringify(body.error)}`);
  }
  return body.result;
}

export function normalizeAccount(raw) {
  if (!raw) return null;
  return {
    owner: raw.owner,
    lamports: String(nativeInteger(raw.lamports)),
    executable: Boolean(raw.executable),
    data: raw.data[0],
  };
}

export async function verified(addresses, commitment = 'finalized', endpoints = ENDPOINTS) {
  const keys = addresses.map(String);
  const BATCH_SIZE = 10; // publicnode caps getMultipleAccounts at 10 accounts per request.
  const allAccounts = [];
  let lastSlots = endpoints.map(() => 0);
  for (let start = 0; start < keys.length; start += BATCH_SIZE) {
    const chunk = keys.slice(start, start + BATCH_SIZE);
    const fetchPair = async minContextSlot => {
      const opts = {
        encoding: 'base64',
        commitment,
        ...(minContextSlot === undefined ? {} : { minContextSlot }),
      };
      const responses = await Promise.all(
        endpoints.map(e => rpc(e, 'getMultipleAccounts', [chunk, opts])),
      );
      const normalized = responses.map(r => r.value.map(normalizeAccount));
      return { responses, normalized };
    };
    let { responses, normalized } = await fetchPair();
    if (stringify(normalized[0]) !== stringify(normalized[1])) {
      const maxSlot = Math.max(...responses.map(r => r.context.slot));
      ({ responses, normalized } = await fetchPair(maxSlot));
    }
    assertSame(normalized[0], normalized[1], `${commitment} getMultipleAccounts`);
    allAccounts.push(...normalized[0]);
    lastSlots = responses.map(r => r.context.slot);
  }
  return {
    accounts: allAccounts,
    slots: lastSlots,
    endpoints,
  };
}

export async function finalizedTransaction(signature, endpoints = ENDPOINTS) {
  const results = await Promise.all(
    endpoints.map(e =>
      rpc(e, 'getTransaction', [
        signature,
        { commitment: 'finalized', maxSupportedTransactionVersion: 0, encoding: 'json' },
      ]),
    ),
  );
  if (!results[0] || !results[1]) return null;
  assertSame(results[0], results[1], `finalized getTransaction ${signature}`);
  return results[0];
}

export async function getChainBlockTime(endpoint, commitment = 'confirmed') {
  const slot = await rpc(endpoint, 'getSlot', [{ commitment }]);
  for (let offset = 0; offset < 12; offset++) {
    const probe = slot - offset;
    if (probe < 0) break;
    const body = await rpcRaw(endpoint, 'getBlockTime', [probe]);
    if (!body.error && Number.isSafeInteger(body.result)) {
      return { slot: probe, blockTime: body.result };
    }
  }
  throw new Error(`Unable to read getBlockTime near slot ${slot} on ${new URL(endpoint).origin}`);
}

export function createDecodeRpcForEndpoint(primaryEndpoint, secondaryEndpoint) {
  const toAccountInfo = (address, raw, slot) =>
    raw
      ? {
          address,
          owner: raw.owner,
          lamports: String(nativeInteger(raw.lamports)),
          executable: Boolean(raw.executable),
          dataB64: raw.data[0],
          slot,
        }
      : null;

  return {
    endpoint: primaryEndpoint,
    async getAccount(address, opts = {}) {
      const res = await rpc(primaryEndpoint, 'getAccountInfo', [
        address,
        { encoding: 'base64', commitment: opts.commitment ?? 'confirmed' },
      ]);
      return toAccountInfo(address, res.value, res.context.slot);
    },
    async getAccounts(addresses, opts = {}) {
      const res = await rpc(primaryEndpoint, 'getMultipleAccounts', [
        addresses,
        { encoding: 'base64', commitment: opts.commitment ?? 'confirmed' },
      ]);
      return res.value.map((a, i) => toAccountInfo(addresses[i], a, res.context.slot));
    },
    async getProgramAccounts() {
      throw new Error('Unexpected getProgramAccounts in simulation');
    },
    async readVerified(addresses, opts = {}) {
      const commitment = opts.commitment ?? 'confirmed';
      const v = await verified(addresses, commitment, [primaryEndpoint, secondaryEndpoint]);
      const primarySlot = v.slots[0];
      const accounts = v.accounts.map((a, i) =>
        a
          ? {
              address: addresses[i],
              owner: a.owner,
              lamports: a.lamports,
              executable: a.executable,
              dataB64: a.data,
              slot: primarySlot,
            }
          : null,
      );
      const read = {
        match: true,
        endpoints: [primaryEndpoint, secondaryEndpoint],
        accounts: accounts.map((a, i) => ({
          address: addresses[i],
          dataHash: hash(Buffer.from(a?.dataB64 ?? '', 'base64')),
          slot: primarySlot,
        })),
      };
      return { accounts, read };
    },
    async getLatestBlockhash(opts = {}) {
      const res = await rpc(primaryEndpoint, 'getLatestBlockhash', [
        { commitment: opts.commitment ?? 'confirmed' },
      ]);
      return {
        blockhash: res.value.blockhash,
        lastValidBlockHeight: res.value.lastValidBlockHeight,
        slot: res.context.slot,
      };
    },
    async simulate(txB64, opts) {
      const params = [
        txB64,
        {
          encoding: 'base64',
          sigVerify: opts.sigVerify,
          replaceRecentBlockhash: opts.replaceRecentBlockhash,
          commitment: opts.commitment ?? 'confirmed',
          ...(opts.accounts ? { accounts: { encoding: 'base64', addresses: opts.accounts } } : {}),
        },
      ];
      const res = await rpc(primaryEndpoint, 'simulateTransaction', params);
      const slot = res.context.slot;
      const value = res.value;
      return {
        err: value.err === null ? null : JSON.stringify(value.err),
        logs: value.logs ?? [],
        slot,
        ...(value.unitsConsumed !== undefined ? { unitsConsumed: Number(value.unitsConsumed) } : {}),
        ...(value.accounts
          ? { accounts: value.accounts.map((a, i) => toAccountInfo(opts.accounts[i], a, slot)) }
          : {}),
      };
    },
    async send() {
      throw new Error('Decode simulation RPC adapter is read-only');
    },
    async getSignatureStatuses() {
      throw new Error('Unexpected getSignatureStatuses in simulation');
    },
  };
}
