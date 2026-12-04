import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import type { AccountInfo, Rpc, SpendingLimitView } from '@opensquadron/contracts';
import { Buffer } from '../write/bytes.ts';
import { accountFilters, requireAddress, spendingLimitView } from '../read/accounts.ts';

/** Receipt, address and freshness checks apply to every account entering a config signature. */
export async function read(rpc: Rpc, addresses: string[], minContextSlot = 0, expectedEndpoints?: string[]): Promise<(AccountInfo | null)[]> {
  const { accounts, read: receipt } = await rpc.readVerified(addresses, { minContextSlot });
  const endpoints = receipt.endpoints.map(e => e.replace(/\/+$/, ''));
  if (!receipt.match || endpoints.length !== 2 || !endpoints[0] || !endpoints[1] || endpoints[0] === endpoints[1]) {
    throw new Error('Stop: independent RPC endpoints did not match');
  }
  const host = (endpoint: string) => { const url = new URL(endpoint); return url.hostname.replace(/\.$/, '') || endpoint; };
  if (host(endpoints[0]) === host(endpoints[1])) throw new Error('Stop: independent RPC hosts are required');
  if (expectedEndpoints && endpoints.slice().sort().join('\n') !== expectedEndpoints.map(e => e.replace(/\/+$/, '')).sort().join('\n')) {
    throw new Error('Spending limit discovery must use the verified RPC pair');
  }
  if (accounts.length !== addresses.length) throw new Error('Verified account count mismatch');
  await Promise.all(accounts.map(async (account, i) => {
    if (!account) return;
    requireAddress(account, addresses[i]!, minContextSlot);
    // The receipt hashes an existence tag (1 present, 0 absent) followed by the data (packages/solana).
    const data = Buffer.from(account.dataB64, 'base64'), tagged = new Uint8Array(data.length + 1);
    tagged[0] = 1; tagged.set(data, 1);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', tagged));
    const hash = [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!receipt.accounts.some(a => a.address === account.address && a.slot === account.slot && a.dataHash === hash)) {
      throw new Error(`Missing verified account receipt: ${account.address}`);
    }
  }));
  return accounts;
}

/**
 * The spending limits of `multisig` for a signing decision. Both pinned readers must enumerate the same accounts,
 * the readers must be the two endpoints `rpc` verifies with, and each limit is then read from both endpoints and
 * decoded. Sorted by address. Use it wherever a signing device decodes or builds a config proposal.
 */
export async function loadSpendingLimitsVerified(rpc: Rpc, readers: readonly [Rpc, Rpc] | undefined, multisig: string, minSlot: number): Promise<SpendingLimitView[]> {
  if (!readers) throw new Error('Member removal requires two pinned spending limit discovery readers');
  await read(rpc, [multisig], minSlot, readers.map(reader => reader.endpoint));
  const lists = await Promise.all(readers.map(reader => reader.getProgramAccounts(squads.PROGRAM_ID.toBase58(),
    accountFilters('SpendingLimit', multisig), { minContextSlot: minSlot })));
  const canonical = lists.map(list => {
    const sorted = list.slice().sort((a, b) => a.address.localeCompare(b.address));
    const addresses = sorted.map(a => new PublicKey(a.address).toBase58());
    if (new Set(addresses).size !== addresses.length) throw new Error('Duplicate spending limit accounts');
    return sorted.map(a => {
      requireAddress(a, a.address, minSlot);
      spendingLimitView(a, multisig);
      return { address: a.address, owner: a.owner, executable: a.executable, lamports: a.lamports, dataB64: a.dataB64 };
    });
  });
  if (JSON.stringify(canonical[0]) !== JSON.stringify(canonical[1])) throw new Error('Stop: spending limit discovery endpoints did not match');
  const addresses = canonical[0]!.map(a => a.address);
  const result: SpendingLimitView[] = [];
  for (let offset = 0; offset < addresses.length; offset += 100) {
    const page = addresses.slice(offset, offset + 100);
    const accounts = await read(rpc, page, minSlot);
    accounts.forEach((a, i) => result.push(spendingLimitView(requireAddress(a, page[i]!, minSlot), multisig)));
  }
  return result;
}

/** Both pinned endpoints must agree on enumeration as well as on individual account bytes. */
export async function limits(rpc: Rpc, readers: readonly [Rpc, Rpc] | undefined, multisig: string, minSlot: number): Promise<Map<string, string[]>> {
  return new Map((await loadSpendingLimitsVerified(rpc, readers, multisig, minSlot)).map(limit => [limit.address, limit.members]));
}
