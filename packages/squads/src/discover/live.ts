/**
 * Explicit opt-in mainnet check; never imported by the package or by the offline tests.
 *
 *   OPENSQUADRON_RPC_URL=<endpoint> node packages/squads/src/discover/live.ts [wallet]
 *
 * The endpoint (which may carry a provider key) is read from the environment; without it the
 * public endpoint is used. With no wallet argument the script reads the first voting member of
 * the public Jupiter squadron and discovers from that key. G-D1 order and limits are read from
 * proof/gates/d1.json when the file exists. Reads only: no signing, no transactions.
 */
import { readFileSync } from 'node:fs';
import { SolanaRpc } from '@opensquadron/solana';
import type { Address } from '@opensquadron/contracts';
import { decodeMultisig, discoverSquadrons } from '@opensquadron/squads';
import type { DiscoveryHistory } from '@opensquadron/squads';

const PUBLIC_ENDPOINT = 'https://api.mainnet-beta.solana.com';
const KNOWN_MULTISIG = 'CpPbqFpDG6TrhNseVpcA4xCTWiKMFgj2D8uyir411pim';
const endpoint = process.env.OPENSQUADRON_RPC_URL || PUBLIC_ENDPOINT;

async function call<T>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(25_000),
    });
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    const json = await response.json() as { error?: unknown; result: T };
    if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error).slice(0, 200)}`);
    return json.result;
  }
  throw new Error(`${method}: retry budget exhausted`);
}

const history: DiscoveryHistory = {
  async signaturesFor(address, o) {
    const rows = await call<{ signature: string; err: unknown }[]>('getSignaturesForAddress', [address, { limit: o.limit, ...(o.before ? { before: o.before } : {}) }]);
    return rows.map(r => ({ signature: r.signature, failed: r.err !== null }));
  },
  async accountKeys(signature) {
    const tx = await call<{ transaction: { message: { accountKeys: (string | { pubkey: string })[] } }; meta: { loadedAddresses?: { writable: string[]; readonly: string[] } } | null } | null>(
      'getTransaction', [signature, { encoding: 'json', maxSupportedTransactionVersion: 0 }]);
    if (!tx) return null;
    const loaded = tx.meta?.loadedAddresses;
    return [...tx.transaction.message.accountKeys.map(k => typeof k === 'string' ? k : k.pubkey), ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  },
};

function gate(): unknown {
  try { return JSON.parse(readFileSync(new URL('../../../../proof/gates/d1.json', import.meta.url), 'utf8')); } catch { return undefined; }
}

const rpc = new SolanaRpc([endpoint, PUBLIC_ENDPOINT === endpoint ? 'https://solana-rpc.publicnode.com' : PUBLIC_ENDPOINT]);
let wallet: Address | undefined = process.argv[2];
if (!wallet) {
  const info = await rpc.getAccount(KNOWN_MULTISIG);
  if (!info) throw new Error('The known multisig is not readable on this endpoint');
  const voter = decodeMultisig(info).members.find(m => (m.permissions.mask & 2) !== 0);
  if (!voter) throw new Error('The known multisig lists no voting member');
  wallet = voter.key.toBase58();
}
const started = Date.now();
const result = await discoverSquadrons({ rpc, history, gate: gate() }, wallet);
console.log(JSON.stringify({
  host: new URL(endpoint).hostname, wallet, method: result.method, plan: result.plan, attempts: result.attempts,
  found: result.squadrons.length, includesKnown: result.squadrons.some(s => s.multisig === KNOWN_MULTISIG),
  ms: Date.now() - started,
}, null, 2));
if (result.squadrons.length === 0) process.exitCode = 1;
