import { writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { ENDPOINTS, assertSame, stringify, hash, nativeInteger } from './core.mjs';

export { pause };

export function save(path, value) {
  const bytes = stringify(value);
  const temp = `${path}.new`;
  const fd = openSync(temp, 'w', 0o600);
  writeFileSync(fd, bytes);
  fsyncSync(fd);
  closeSync(fd);
  renameSync(temp, path);
  return hash(bytes);
}

export async function rpc(endpoint, method, params = [], { retries = 8, allowError = false } = {}) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 429 || response.status === 503) {
      const waitMs = Math.min(30_000, 1000 * 2 ** attempt);
      await pause(waitMs);
      continue;
    }
    if (!response.ok) throw new Error(`RPC HTTP ${response.status} ${method} ${endpoint}`);
    const data = await response.json();
    if (data.error) {
      if (data.error.code === 429 || data.error.code === -32005) {
        const waitMs = Math.min(30_000, 1000 * 2 ** attempt);
        await pause(waitMs);
        continue;
      }
      if (allowError) return { rpcError: data.error };
      throw new Error(`RPC ${method} (${endpoint}): ${JSON.stringify(data.error)}`);
    }
    return data.result;
  }
  throw new Error(`RPC rate limit exhausted for ${method} (${endpoint})`);
}

export async function verified(addresses) {
  const list = addresses.map(a => typeof a === 'string' ? a : a.toBase58());
  const accounts = [];
  const slotsByBatch = [];
  // PublicNode accepts at most 10 accounts per getMultipleAccounts request.
  for (let offset = 0; offset < list.length; offset += 10) {
    const chunk = list.slice(offset, offset + 10);
    const responses = await Promise.all(
      ENDPOINTS.map(e => rpc(e, 'getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'finalized' }])),
    );
    const normalized = responses.map(r => r.value.map(a => a ? {
      owner: a.owner,
      lamports: nativeInteger(a.lamports).toString(),
      executable: !!a.executable,
      data: a.data[0],
    } : null));
    assertSame(normalized[0], normalized[1], `getMultipleAccounts[${offset}..${offset + chunk.length - 1}]`);
    accounts.push(...normalized[0]);
    slotsByBatch.push(responses.map(r => r.context.slot));
  }
  return { accounts, slots: slotsByBatch[0] ?? [], slotsByBatch, endpoints: ENDPOINTS };
}

export async function verifiedRent(size) {
  const values = await Promise.all(
    ENDPOINTS.map(e => rpc(e, 'getMinimumBalanceForRentExemption', [size, { commitment: 'finalized' }])),
  );
  const exact = values.map(v => nativeInteger(v).toString());
  assertSame(exact[0], exact[1], `rent(${size})`);
  return exact[0];
}

export async function finalizedTransaction(signature) {
  const results = await Promise.all(
    ENDPOINTS.map(e => rpc(e, 'getTransaction', [signature, {
      commitment: 'finalized',
      maxSupportedTransactionVersion: 0,
      encoding: 'json',
    }])),
  );
  if (!results[0] || !results[1]) return null;
  assertSame(results[0], results[1], `getTransaction(${signature})`);
  return results[0];
}
