/** Opt-in keyless, read-only mainnet proof. Not imported by production or the offline test runner. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { SquadronSnapshotSchema } from '@opensquadron/contracts';
import { TreasuryCardSchema } from '@opensquadron/contracts/agentic';
import type { ToolAuthorization } from '@opensquadron/mcp';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from '../../routes/read/index.ts';
import { createMcpEndpoint } from './index.ts';
import { createReadToolHandlers } from './read.ts';
import { treasuryAcceptance } from './acceptance.ts';
import { proofHandlers, withEndpoint } from './test-support.ts';

const started = performance.now();
const endpoints = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
const multisig = process.argv[2] ?? '11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS';
const observedAt = Date.now();
const calls: { endpoint: string; request: unknown; responseText: string }[] = [];
const readMethods = new Set(['getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getTokenAccountsByOwner']);
const recordingFetch: typeof fetch = async (input, init) => {
  const endpoint = String(input);
  assert(endpoints.some(e => new URL(e).href === endpoint));
  const request = JSON.parse(String(init?.body));
  for (const row of Array.isArray(request) ? request : [request]) assert(readMethods.has(row.method), `Read-only RPC required: ${row.method}`);
  const response = await fetch(input, init);
  const responseText = await response.text();
  if (response.ok) calls.push({ endpoint, request, responseText });
  return new Response(responseText, { status: response.status, headers: { 'content-type': 'application/json' } });
};
const rpc = new SolanaRpc(endpoints, { fetch: recordingFetch, timeoutMs: 20_000, retries: 0, batchSize: 1 });
const source = createChainReadSource(rpc, { now: () => observedAt });
const snapshot = SquadronSnapshotSchema.parse(await source.snapshot(multisig));
// This is a read instrument with a controlled local principal, not a wallet-login proof.
const principal = { key: snapshot.members[0]!.key, scopes: ['read' as const], mode: 'local' as const };
const owner = JSON.parse(await readFile(new URL('../../../../../docs/decisions/owner.json', import.meta.url), 'utf8')) as {
  decisions: { key: string; answer?: { host?: string; mcp?: string } }[];
};
const domain = owner.decisions.find(d => d.key === 'domain')?.answer;
const appOrigin = `https://${domain?.host ?? 'app.opensquadron.com'}`;
const mcpOrigin = `https://${domain?.mcp ?? 'mcp.opensquadron.com'}`;
const handlers = proofHandlers(createReadToolHandlers({ source, appOrigin,
  now: () => observedAt, evaluations: async () => [] }));
let membershipChecks = 0;
const assertAccess: ToolAuthorization['assertAccess'] = async (identity, address) => {
  const current = await source.snapshot(address);
  assert(current.members.some(member => member.key === identity.key));
  membershipChecks++;
};
const inProcess = await treasuryAcceptance({ principal, handlers, assertAccess, multisig });
const http = await withEndpoint(createMcpEndpoint({
  handlers, assertAccess, origin: mcpOrigin, challenge: 'Bearer realm="mcp01-proof"',
  authenticate: async header => { assert.equal(header, 'Bearer proof-token'); return principal; },
}), async send => {
  const list = await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.status, 200); assert.equal(list.body.result.tools.length, 13);
  assert.equal(list.headers['mcp-session-id'], undefined);
  const result = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_treasury', arguments: { multisig } } });
  assert.equal(result.status, 200); assert.notEqual(result.body.result.isError, true);
  const treasury = TreasuryCardSchema.parse(result.body.result.structuredContent);
  assert.equal(treasury.multisig, multisig);
  return { tools: list.body.result.tools.length, treasury };
});
const proof = {
  instrument: 'MCP SDK Client over InMemoryTransport; stateless Streamable HTTP over Unix socket; read-only public mainnet RPC; frozen TreasuryCard schema',
  limitations: 'Controlled local identity; no wallet login, card rendering, signatures or chain writes. No policy is configured in this proof host. Valuation inherits SRV-03 coverage and fee limitations.',
  observedAt, multisig, inProcess, http, membershipChecks, calls,
};
await mkdir(new URL('./evidence/', import.meta.url), { recursive: true });
const path = new URL('./evidence/live-mainnet.json', import.meta.url);
const bytes = JSON.stringify(proof, null, 2) + '\n';
await writeFile(path, bytes);
console.log(`PASS tools=13/13 instruments=2/2 rpc=${calls.length} sha256=${createHash('sha256').update(bytes).digest('hex')} duration=${((performance.now()-started)/1000).toFixed(1)}s receipt=${path.pathname}`);
