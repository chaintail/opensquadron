import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { SolanaRpc } from '@opensquadron/solana';
import { createReadRouter } from './router.ts';
import { createChainReadSource } from './source.ts';
import { withReadHttp } from './http-proof.ts';

type Request = { id: number; method: string; params: unknown[] };
const bytes = await readFile(new URL('./fixtures/mainnet.json', import.meta.url));
const integrity = JSON.parse(await readFile(new URL('./fixtures/integrity.json', import.meta.url), 'utf8')) as Record<string, string>;
assert.equal(createHash('sha256').update(bytes).digest('hex'), integrity['mainnet.json']);
const recording = JSON.parse(bytes.toString('utf8')) as {
  observedAt: number; multisig: string;
  calls: { endpoint: string; request: Request; responseText: string }[];
  responses: Record<string, unknown>;
};

test('recorded public mainnet reads reproduce all four HTTP responses offline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: recording.observedAt });
  const key = (endpoint: string, request: Request) => JSON.stringify([endpoint, request.method, request.params]);
  const queues = new Map<string, string[]>();
  for (const row of recording.calls) {
    const signature = key(row.endpoint, row.request);
    queues.set(signature, [...(queues.get(signature) ?? []), row.responseText]);
  }
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const request = JSON.parse(String(init?.body)) as Request;
    assert(!Array.isArray(request), 'Public RPC requests must be individual');
    const response = queues.get(key(String(input), request))?.shift();
    assert(response, `Unrecorded call: ${request.method}`);
    calls++;
    // Preserve all monetary wire tokens while adjusting only the transport request id.
    return new Response(response.replace(/"id"\s*:\s*[0-9]+/g, `"id":${request.id}`), { status: 200 });
  };
  const endpoints = [...new Set(recording.calls.map(c => c.endpoint))];
  const rpc = new SolanaRpc(endpoints, { fetch: fetcher, retries: 0, batchSize: 1 });
  const source = createChainReadSource(rpc, { now: () => recording.observedAt, coverage: 'jupiter' });
  await withReadHttp(createReadRouter(source, () => recording.observedAt), async get => {
    for (const resource of ['overview', 'positions', 'risk', 'health']) {
      const result = await get(`/v1/squadrons/${recording.multisig}/${resource}`);
      assert.equal(result.status, 200, `${resource}: ${JSON.stringify(result.body)}`);
      assert.deepEqual(result.body, recording.responses[resource]);
    }
  });
  assert.equal(calls, recording.calls.length);
  assert([...queues.values()].every(q => q.length === 0));
});
