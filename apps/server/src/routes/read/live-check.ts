/** Opt-in read-only acceptance against free public RPCs. Never imported by the route loader. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { FindingSchema, PerpPositionSchema, RiskReportSchema, SquadronOverviewSchema } from '@opensquadron/contracts';
import { SolanaRpc } from '@opensquadron/solana';
import { createChainReadSource } from './source.ts';
import { createReadRouter } from './router.ts';
import { withReadHttp } from './http-proof.ts';

const endpoints = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
const multisig = process.argv[2] ?? '11dEG3B6LHrhpwzScKtx4HNY3Nmdp9uCRvJJpCMoTdS';
const observedAt = Date.now();
const calls: { endpoint: string; request: unknown; responseText: string }[] = [];
const readMethods = new Set(['getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getTokenAccountsByOwner']);
const recordingFetch: typeof fetch = async (input, init) => {
  const endpoint = String(input);
  assert(endpoints.some(e => new URL(e).href === endpoint));
  const request = JSON.parse(String(init?.body)) as { method: string } | { method: string }[];
  for (const row of Array.isArray(request) ? request : [request]) assert(readMethods.has(row.method), `Read-only method required: ${row.method}`);
  const result = await fetch(input, init);
  const body = await result.text();
  if (result.ok) calls.push({ endpoint, request, responseText: body });
  return new Response(body, { status: result.status, headers: { 'content-type': 'application/json' } });
};
const rpc = new SolanaRpc(endpoints, { fetch: recordingFetch, timeoutMs: 20_000, retries: 0, batchSize: 1 });
const source = createChainReadSource(rpc, { now: () => observedAt });
const responses: Record<string, unknown> = {};
await withReadHttp(createReadRouter(source, () => observedAt), async get => {
  for (const [resource, schema] of [ ['overview', SquadronOverviewSchema], ['positions', PerpPositionSchema.array()], ['risk', RiskReportSchema], ['health', FindingSchema.array()] ] as const) {
    const result = await get(`/v1/squadrons/${multisig}/${resource}`);
    assert.equal(result.status, 200, `${resource}: ${JSON.stringify(result.body)}`);
    responses[resource] = schema.parse(result.body);
  }
});
await mkdir(new URL('./fixtures/', import.meta.url), { recursive: true });
const path = new URL('./fixtures/mainnet.json', import.meta.url);
const text = JSON.stringify({ instrument: 'HTTP GET over Unix socket; live mainnet account reads; frozen contract Zod schemas', observedAt, multisig, calls, responses }, null, 2) + '\n';
await writeFile(path, text);
console.log(`PASS responses=4/4 calls=${calls.length} sha256=${createHash('sha256').update(text).digest('hex')} receipt=${path.pathname}`);
