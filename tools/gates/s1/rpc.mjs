import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { AddressLookupTableAccount, AddressLookupTableProgram, PublicKey } from '@solana/web3.js';
import { ENDPOINTS, assertSame, hash, nativeInteger, stringify } from './core.mjs';

export { pause };

export function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const bytes = stringify(value);
  writeFileSync(`${path}.new`, bytes, { mode: 0o600 });
  renameSync(`${path}.new`, path);
  return hash(bytes);
}

export async function rpc(endpoint, method, params = []) {
  for (let attempt = 0; attempt < 7; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(25_000),
      });
      if (response.status === 429 || response.status >= 500) {
        await pause(Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }
      if (!response.ok) {
        throw new Error(`RPC HTTP ${response.status} ${method} ${endpoint}`);
      }
      const data = await response.json();
      if (data.error) {
        if (data.error.code === 429 || /too many requests/i.test(data.error.message ?? '')) {
          await pause(Math.min(30_000, 1000 * 2 ** attempt));
          continue;
        }
        throw new Error(`RPC ${method} (${endpoint}): ${JSON.stringify(data.error)}`);
      }
      return data.result;
    } catch (error) {
      if (attempt < 6 && (error.name === 'TimeoutError' || /fetch failed/i.test(error.message))) {
        await pause(Math.min(20_000, 1000 * 2 ** attempt));
        continue;
      }
      throw error;
    }
  }
  throw new Error(`RPC retries exhausted: ${method} ${endpoint}`);
}

export async function verified(addresses) {
  const list = addresses.map(String);
  if (list.length === 0) return { accounts: [], slots: [], endpoints: ENDPOINTS };
  const accounts = [];
  let slots = [];
  for (let i = 0; i < list.length; i += 8) {
    const chunk = list.slice(i, i + 8);
    const responses = await Promise.all(
      ENDPOINTS.map((e) => rpc(e, 'getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'finalized' }])),
    );
    const normalized = responses.map((r) =>
      r.value.map((a) =>
        a
          ? {
              owner: a.owner,
              lamports: String(nativeInteger(a.lamports)),
              executable: Boolean(a.executable),
              data: a.data[0],
            }
          : null,
      ),
    );
    assertSame(normalized[0], normalized[1], `getMultipleAccounts(${chunk.join(',')})`);
    accounts.push(...normalized[0]);
    slots = responses.map((r) => r.context.slot);
  }
  return {
    accounts,
    slots,
    endpoints: ENDPOINTS,
  };
}

export async function verifiedRent(bytes) {
  const values = await Promise.all(
    ENDPOINTS.map((e) => rpc(e, 'getMinimumBalanceForRentExemption', [bytes, { commitment: 'finalized' }])),
  );
  const normalized = values.map((v) => String(nativeInteger(v)));
  assertSame(normalized[0], normalized[1], `getMinimumBalanceForRentExemption(${bytes})`);
  return BigInt(normalized[0]);
}

export async function verifiedLookupTables(addresses) {
  const unique = [...new Set(addresses.map(String))];
  if (unique.length === 0) return [];
  const read = await verified(unique);
  return unique.map((addr, i) => {
    const account = read.accounts[i];
    if (!account) throw new Error(`Missing lookup table ${addr}`);
    if (account.owner !== AddressLookupTableProgram.programId.toBase58()) {
      throw new Error(`Lookup table ${addr} has unexpected owner ${account.owner}`);
    }
    const table = new AddressLookupTableAccount({
      key: new PublicKey(addr),
      state: AddressLookupTableAccount.deserialize(Buffer.from(account.data, 'base64')),
    });
    if (!table.isActive()) throw new Error(`Lookup table ${addr} is deactivated`);
    return table;
  });
}

export async function finalizedTransaction(signature) {
  const result = await Promise.all(
    ENDPOINTS.map((e) =>
      rpc(e, 'getTransaction', [
        signature,
        { commitment: 'finalized', maxSupportedTransactionVersion: 0, encoding: 'json' },
      ]),
    ),
  );
  if (!result[0] || !result[1]) return null;
  assertSame(result[0], result[1], `getTransaction(${signature})`);
  return result[0];
}

export async function httpJson(url, init = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(25_000) });
    if (response.status === 429 || response.status >= 500) {
      await pause(Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${url}: ${text.slice(0, 400)}`);
    }
    return { status: response.status, json, headers: Object.fromEntries(response.headers.entries()) };
  }
  throw new Error(`HTTP retries exhausted: ${url}`);
}
