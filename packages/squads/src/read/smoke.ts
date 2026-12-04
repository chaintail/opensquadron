/** Explicit opt-in, keyless mainnet reads. Never imported by the package or offline tests. */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SquadronSnapshotSchema } from '@opensquadron/contracts';
import type { AccountInfo, Address, ProgramAccountFilter, ReadOptions, Rpc } from '@opensquadron/contracts';
import { loadSquadron } from './load.ts';

const PUBLIC_ENDPOINTS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'] as const;
const MULTISIGS = [
  '11B3cVBhBAryMehSmUwKr3ogJ13Dxy6CGPRjSZ6sS6s',
  '11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS',
  '12dEW8L9GqAXTkFKkz1wWRzFZCMmiPeYkX7Vg7FqFp2',
];
interface WireAccount { owner: string; lamports: string; executable: boolean; data: [string, string] }
interface Context<T> { context: { slot: number }; value: T }

/** A deliberately read-only smoke adapter until SOL-01 supplies the production Rpc. */
class PublicReadRpc implements Rpc {
  readonly endpoint: string;
  readonly evidence: AccountInfo[] = [];
  constructor(endpoint: string) { this.endpoint = endpoint; }

  async request<T>(method: 'getAccountInfo' | 'getMultipleAccounts' | 'getProgramAccounts', params: unknown[]): Promise<T> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fetch(this.endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(25000),
      });
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
      // Preserve exact lamport strings before JSON.parse can coerce a u64 to number.
      const json = JSON.parse((await response.text()).replace(/("lamports"\s*:\s*)([0-9]+)/g, '$1"$2"')) as { error?: unknown; result: T };
      if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
      return json.result;
    }
    throw new Error(`${method}: retry budget exhausted`);
  }
  account(address: string, raw: WireAccount, slot: number): AccountInfo {
    if (typeof raw.lamports !== 'string' || !/^[0-9]+$/.test(raw.lamports) || raw.data[1] !== 'base64') throw new Error('Invalid RPC account encoding');
    const account = { address, owner: raw.owner, lamports: raw.lamports, executable: raw.executable, dataB64: raw.data[0], slot };
    this.evidence.push(account);
    return account;
  }
  config(options: ReadOptions = {}) { return { encoding: 'base64', commitment: options.commitment ?? 'confirmed', ...(options.minContextSlot === undefined ? {} : { minContextSlot: options.minContextSlot }) }; }
  async getAccount(address: Address, options?: ReadOptions): Promise<AccountInfo | null> {
    const result = await this.request<Context<WireAccount | null>>('getAccountInfo', [address, this.config(options)]);
    return result.value ? this.account(address, result.value, result.context.slot) : null;
  }
  async getAccounts(addresses: Address[], options?: ReadOptions): Promise<(AccountInfo | null)[]> {
    const result = await this.request<Context<(WireAccount | null)[]>>('getMultipleAccounts', [addresses, this.config(options)]);
    return result.value.map((a, i) => a ? this.account(addresses[i]!, a, result.context.slot) : null);
  }
  async getProgramAccounts(programId: Address, filters: ProgramAccountFilter[], options?: ReadOptions): Promise<AccountInfo[]> {
    const result = await this.request<Context<{ pubkey: string; account: WireAccount }[]>>('getProgramAccounts', [programId, {
      ...this.config(options), withContext: true,
      filters: filters.map(f => 'dataSize' in f ? f : { memcmp: { offset: f.memcmp.offset, bytes: f.memcmp.bytesB58 } }),
    }]);
    return result.value.map(a => this.account(a.pubkey, a.account, result.context.slot));
  }
  async readVerified(): ReturnType<Rpc['readVerified']> { throw new Error('Smoke adapter has no verified signing path'); }
  async getLatestBlockhash(): ReturnType<Rpc['getLatestBlockhash']> { throw new Error('Not a smoke read'); }
  async simulate(): ReturnType<Rpc['simulate']> { throw new Error('Not a smoke read'); }
  async send(): ReturnType<Rpc['send']> { throw new Error('Transactions are forbidden'); }
  async getSignatureStatuses(): ReturnType<Rpc['getSignatureStatuses']> { throw new Error('Not a smoke read'); }
}

export async function smoke(receiptPath: string): Promise<void> {
  const started = performance.now();
  const failures: string[] = [];
  const results = [];
  for (const multisig of MULTISIGS) {
    let success = false;
    for (const endpoint of PUBLIC_ENDPOINTS) {
      const rpc = new PublicReadRpc(endpoint);
      try {
        const snapshot = await loadSquadron(rpc, multisig);
        SquadronSnapshotSchema.parse(snapshot);
        results.push({ endpoint, snapshot, accounts: rpc.evidence, accountHashes: rpc.evidence.map(a => ({ address: a.address, sha256: createHash('sha256').update(Buffer.from(a.dataB64, 'base64')).digest('hex') })) });
        success = true;
        break;
      } catch (error) { failures.push(`${multisig} ${endpoint}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (!success) break;
  }
  const receipt = resolve(receiptPath);
  mkdirSync(dirname(receipt), { recursive: true });
  const body = JSON.stringify({ instrument: 'loadSquadron / keyless read-only mainnet RPC', observedAt: new Date().toISOString(), passed: results.length, total: 3, failures, results }, null, 2) + '\n';
  writeFileSync(receipt, body);
  const passed = results.length === 3;
  console.log(`${passed ? 'PASS' : 'FAIL'} mainnet=${results.length}/3 sha=${createHash('sha256').update(body).digest('hex')} duration=${((performance.now() - started) / 1000).toFixed(2)}s receipt=${receipt}`);
  if (!passed) { console.error(failures.join('\n')); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await smoke(process.argv[2] ?? '/tmp/sq01-mainnet.json');
}
