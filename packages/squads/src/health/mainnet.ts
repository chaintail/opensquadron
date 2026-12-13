/**
 * Explicit opt-in, keyless, read-only mainnet run of H1 to H7 against public multisigs.
 * Never imported by the package or by offline tests. Usage: node src/health/mainnet.ts [multisig ...]
 * Environment: SQ_RPC_PRIMARY and SQ_RPC_SECONDARY override the two public endpoints.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AccountInfo, Address, Finding, ProgramAccountFilter, ReadOptions, Rpc } from '@opensquadron/contracts';
import { loadHealth } from './load.ts';
import { parseWireTransaction } from './nonce.ts';
import type { ChainTransaction, HealthHistory } from './nonce.ts';

const PRIMARY = process.env.SQ_RPC_PRIMARY ?? 'https://api.mainnet-beta.solana.com';
const SECONDARY = process.env.SQ_RPC_SECONDARY ?? 'https://solana-rpc.publicnode.com';
const MULTISIGS = [
  '11B3cVBhBAryMehSmUwKr3ogJ13Dxy6CGPRjSZ6sS6s',
  '11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS',
  '12dEW8L9GqAXTkFKkz1wWRzFZCMmiPeYkX7Vg7FqFp2',
];
interface WireAccount { owner: string; lamports: string; executable: boolean; data: [string, string] }
interface Context<T> { context: { slot: number }; value: T }

async function call<T>(endpoint: string, method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(25000),
    });
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    // Keep lamports exact: quote the integer before JSON.parse can coerce it.
    const json = JSON.parse((await response.text()).replace(/("lamports"\s*:\s*)([0-9]+)/g, '$1"$2"')) as { error?: unknown; result: T };
    if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
    return json.result;
  }
  throw new Error(`${method}: retry budget exhausted`);
}

function account(address: string, raw: WireAccount, slot: number): AccountInfo {
  if (typeof raw.lamports !== 'string' || !/^[0-9]+$/.test(raw.lamports) || raw.data[1] !== 'base64') throw new Error('Invalid RPC account encoding');
  return { address, owner: raw.owner, lamports: raw.lamports, executable: raw.executable, dataB64: raw.data[0], slot };
}
const config = (o: ReadOptions = {}) => ({ encoding: 'base64', commitment: o.commitment ?? 'confirmed', ...(o.minContextSlot === undefined ? {} : { minContextSlot: o.minContextSlot }) });
const sha = (a: AccountInfo | null) => a ? createHash('sha256').update(Buffer.from([1])).update(Buffer.from(a.dataB64, 'base64')).digest('hex') : 'absent';

/** Read-only adapter: reads from both public endpoints and compares account bytes. It has no signing path. */
class PublicRpc implements Rpc {
  readonly endpoint = PRIMARY;
  async getAccounts(addresses: Address[], o?: ReadOptions, endpoint = PRIMARY): Promise<(AccountInfo | null)[]> {
    const out: (AccountInfo | null)[] = [];
    for (let i = 0; i < addresses.length; i += 100) {
      const chunk = addresses.slice(i, i + 100);
      const r = await call<Context<(WireAccount | null)[]>>(endpoint, 'getMultipleAccounts', [chunk, config(o)]);
      r.value.forEach((a, j) => out.push(a ? account(chunk[j]!, a, r.context.slot) : null));
    }
    return out;
  }
  async getAccount(address: Address, o?: ReadOptions): Promise<AccountInfo | null> { return (await this.getAccounts([address], o))[0] ?? null; }
  async getProgramAccounts(programId: Address, filters: ProgramAccountFilter[], o?: ReadOptions): Promise<AccountInfo[]> {
    const r = await call<Context<{ pubkey: string; account: WireAccount }[]>>(PRIMARY, 'getProgramAccounts', [programId, {
      ...config(o), withContext: true,
      filters: filters.map(f => 'dataSize' in f ? f : { memcmp: { offset: f.memcmp.offset, bytes: f.memcmp.bytesB58 } }),
    }]);
    return r.value.map(a => account(a.pubkey, a.account, r.context.slot));
  }
  async readVerified(addresses: Address[], o?: ReadOptions): ReturnType<Rpc['readVerified']> {
    const first = await this.getAccounts(addresses, o, PRIMARY);
    const second = await this.getAccounts(addresses, { ...o, minContextSlot: undefined }, SECONDARY);
    const match = first.every((a, i) => sha(a) === sha(second[i] ?? null));
    return {
      accounts: first,
      read: { accounts: first.flatMap(a => a ? [{ address: a.address, dataHash: sha(a), slot: a.slot }] : []), endpoints: [PRIMARY, SECONDARY], match },
    };
  }
  async getLatestBlockhash(): ReturnType<Rpc['getLatestBlockhash']> { throw new Error('Not a health read'); }
  async simulate(): ReturnType<Rpc['simulate']> { throw new Error('Not a health read'); }
  async send(): ReturnType<Rpc['send']> { throw new Error('Transactions are forbidden'); }
  async getSignatureStatuses(): ReturnType<Rpc['getSignatureStatuses']> { throw new Error('Not a health read'); }
}

const history: HealthHistory = {
  async signaturesFor(address, limit) {
    const rows = await call<{ signature: string; err: unknown }[]>(PRIMARY, 'getSignaturesForAddress', [address, { limit, commitment: 'confirmed' }]);
    return rows.map(r => ({ signature: r.signature, failed: r.err !== null }));
  },
  async transaction(signature): Promise<ChainTransaction | null> {
    const tx = await call<{ transaction: [string, string]; meta?: { err?: unknown } | null } | null>(PRIMARY, 'getTransaction', [signature, { encoding: 'base64', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    if (!tx || tx.transaction[1] !== 'base64') return null;
    const failed = tx.meta?.err === undefined ? undefined : tx.meta.err !== null;
    return { ...parseWireTransaction(tx.transaction[0]), failed };
  },
};

export async function run(multisigs: string[]): Promise<boolean> {
  let ok = true;
  for (const multisig of multisigs) {
    console.log(`\n${multisig}`);
    try {
      const findings: Finding[] = await loadHealth(new PublicRpc(), multisig, { history });
      for (const f of findings) {
        const note = f.inputs.notRun ? `  [not run: ${f.inputs.notRun}]` : '';
        console.log(`  ${f.verdict.padEnd(6)} ${f.check.padEnd(30)} ${f.title}${note}`);
      }
    } catch (error) {
      ok = false;
      console.log(`  FAIL ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`\n${ok ? 'PASS' : 'FAIL'} multisigs=${multisigs.length}`);
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const given = process.argv.slice(2);
  if (!(await run(given.length > 0 ? given : MULTISIGS))) process.exitCode = 1;
}
