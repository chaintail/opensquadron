/** Optional public-chain treasury rehearsal. No API sessions, signing or submission. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SquadronSnapshotSchema } from '@opensquadron/contracts';
import { TOOL_NAMES } from '@opensquadron/contracts/agentic';
import { createLocalHost, startLocalHttp } from '@opensquadron/mcp/server';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from '../../../apps/server/src/routes/read/index.ts';
import { createReadToolHandlers } from '../../../apps/server/src/mcp-host/endpoint/read.ts';

const multisig = '11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS';
const providers = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
const allowed = new Set(['getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getTokenAccountsByOwner']);

export async function publicRead(run) {
  const counts = new Map();
  const rpc = new SolanaRpc(providers, {
    batchSize: 1, timeoutMs: 20_000, retries: 0,
    async fetch(input, init) {
      const url = new URL(input);
      assert.ok(providers.some(provider => url.href === new URL(provider).href));
      assert.equal(init?.method, 'POST');
      const items = JSON.parse(String(init.body));
      for (const { method } of Array.isArray(items) ? items : [items]) {
        assert.ok(allowed.has(method), 'public-read method outside allowlist');
        counts.set(method, (counts.get(method) ?? 0) + 1);
      }
      return fetch(url, { ...init, redirect: 'error', credentials: 'omit' });
    },
  });
  const source = createChainReadSource(rpc);
  const snapshot = async () => SquadronSnapshotSchema.parse(await source.snapshot(multisig));
  const state = await snapshot();
  assert.equal(state.multisig, multisig);
  assert.ok(state.members.length > 0);
  const member = state.members[0].key;
  let checked = 0;
  const read = createReadToolHandlers({ source, appOrigin: 'https://app.opensquadron.com', evaluations: async () => [] });
  // This local listener has one read handler for one public address. No hosted credentials.
  const handlers = Object.fromEntries(TOOL_NAMES.map(name => [name, async () => { throw new Error('Outside treasury check'); }]));
  handlers.get_treasury = read.get_treasury;
  const host = createLocalHost({
    member, handlers,
    async members(address) {
      assert.equal(address, multisig);
      const latest = await snapshot();
      checked++;
      return latest.members.map(row => row.key);
    },
  });
  const token = randomBytes(32).toString('hex');
  const http = await startLocalHttp({ host, token, bindHost: '127.0.0.1', port: 0 });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(http.url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    });
    const result = await run(transport, multisig);
    assert.ok(checked > 0 && counts.size > 0);
    return { ...result, membershipChecks: checked, rpcReads: Object.fromEntries(counts) };
  } finally { await http.close(); }
}
