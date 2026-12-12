import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Transport } from '../src/transport.ts';

test('default globalThis.fetch binds receiver to globalThis (prevents browser Illegal invocation)', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  function strictFetch(this: unknown, _input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    calls++;
    const req = JSON.parse(String(init?.body)) as { id: number };
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: 42 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
  }
  globalThis.fetch = strictFetch as typeof fetch;
  try {
    const transport = new Transport(['https://rpc.example.test'], { retries: 0, retryDelayMs: 0, batchSize: 1 });
    const res = await transport.call('getSlot', []);
    assert.equal(res.value, '42');
    assert.equal(calls, 1);

    // Passing globalThis.fetch explicitly must also preserve the globalThis receiver.
    const explicit = new Transport(['https://rpc.example.test'], {
      fetch: globalThis.fetch,
      retries: 0,
      retryDelayMs: 0,
      batchSize: 1,
    });
    const res2 = await explicit.call('getSlot', []);
    assert.equal(res2.value, '42');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('read sharing: one request per identical pure read, failures and sends are never reused', async () => {
  const { forgetSharedReads, shareReads } = await import('../src/transport.ts');
  const bodies: { method: string; params: unknown }[] = [];
  let status = 200;
  let contextSlot: number | undefined;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown };
    bodies.push({ method: req.method, params: req.params });
    await new Promise(resolve => setTimeout(resolve, 5));
    if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (status !== 200) return new Response('{}', { status });
    const result = contextSlot === undefined ? (String(url).includes('two') ? 2 : 1) : { context: { slot: contextSlot }, value: null };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), { status: 200 });
  }) as typeof globalThis.fetch;
  const opts = { fetch, retries: 0, retryDelayMs: 0, batchSize: 1, projectionReads: true };
  const a = new Transport(['https://one.example.test', 'https://two.example.test'], opts);
  const b = new Transport(['https://one.example.test'], opts);
  const count = (method: string) => bodies.filter(x => x.method === method).length;
  const read = (t: Transport, params: unknown[], pinned?: string, o?: { signal?: AbortSignal }) => t.call('getAccountInfo', params, pinned, o);
  const key = ['K', { commitment: 'confirmed', encoding: 'base64' }];
  const reordered = ['K', { encoding: 'base64', commitment: 'confirmed' }];

  await Promise.all([read(a, key), read(a, key)]);
  assert.equal(count('getAccountInfo'), 2, 'off by default');

  shareReads();
  try {
    bodies.length = 0;
    const [x, y] = await Promise.all([read(a, key), read(b, reordered)]);
    assert.deepEqual([x.value, y.value], ['1', '1']);
    await read(a, key);
    assert.equal(count('getAccountInfo'), 1, 'in flight shared across transports, then reused');
    await read(a, ['K', { commitment: 'finalized', encoding: 'base64' }]);
    assert.equal((await read(a, key, 'https://two.example.test/')).value, '2');
    assert.equal(count('getAccountInfo'), 3, 'other params and other endpoints read on their own');

    const controller = new AbortController();
    const aborted = read(a, ['L'], undefined, { signal: controller.signal });
    const other = read(b, ['L']);
    controller.abort();
    await assert.rejects(aborted);
    assert.equal((await other).value, '1', 'one caller stopping does not cancel the read for others');

    // A transport whose own fetch is cancelled (the web wraps fetch with its query's signal) stops only its callers.
    const stop = new AbortController();
    const cancelling = new Transport(['https://one.example.test'], { ...opts, fetch: ((input: string | URL | Request, init?: RequestInit) => fetch(input, { ...init, signal: stop.signal })) as typeof globalThis.fetch });
    const first = cancelling.call('getAccountInfo', ['N']);
    const joined = read(b, ['N']);
    stop.abort();
    await assert.rejects(first);
    assert.equal((await joined).value, '1', 'a caller that joined reads again on its own');

    await a.call('getLatestBlockhash', []);
    await a.call('getLatestBlockhash', []);
    assert.equal(count('getLatestBlockhash'), 2, 'blockhash is never shared');

    contextSlot = 4;
    await read(a, ['M', { minContextSlot: 5 }]);
    await read(a, ['M', { minContextSlot: 5 }]);
    contextSlot = 5;
    await read(a, ['M', { minContextSlot: 5 }]);
    await read(a, ['M', { minContextSlot: 5 }]);
    assert.equal(bodies.filter(x => JSON.stringify(x.params).includes('"M"')).length, 3, 'an answer behind minContextSlot is not kept');
    contextSlot = undefined;

    bodies.length = 0;
    status = 500;
    await Promise.all([assert.rejects(read(a, ['F'], 'https://one.example.test/')), assert.rejects(read(b, ['F']))]);
    status = 200;
    await read(a, ['F'], 'https://one.example.test/');
    assert.equal(count('getAccountInfo'), 2, 'a shared failure fails for both and is not kept');

    forgetSharedReads();
    await read(a, ['F'], 'https://one.example.test/');
    assert.equal(count('getAccountInfo'), 3, 'a read after forgetSharedReads reaches the network');

    await a.call('sendTransaction', ['AQ==']);
    await read(a, ['F'], 'https://one.example.test/');
    assert.equal(count('getAccountInfo'), 4, 'a send clears kept answers');
  } finally {
    shareReads(false);
  }
});

test('projection reuse cannot supply a completed or pending answer to a signing reader', async () => {
  const { shareReads, forgetSharedReads } = await import('../src/transport.ts');
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let reads = 0;
  const fetch = (async (_: unknown, init?: RequestInit) => {
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    const revision = ++reads;
    if (revision === 1) {
      started.resolve();
      await hold.promise;
    }
    return Response.json({ jsonrpc: '2.0', id, result: 'revision-' + revision });
  }) as typeof globalThis.fetch;
  const url = ['https://one.example.test'];
  const opts = { fetch, retries: 0, batchSize: 1 };
  const projection = new Transport(url, { ...opts, projectionReads: true });
  const signer = new Transport(url, opts);
  const read = (transport: Transport) => transport.call('getAccountInfo', ['Vault']).then(({ value }) => value);
  shareReads();
  try {
    const old = read(projection);
    await started.promise;
    const separate = read(signer);
    // Finish the original request as well, so the negative control reports a
    // stale result directly instead of hanging when the two reads are joined.
    await Promise.resolve();
    hold.resolve();
    assert.equal(await old, 'revision-1');
    assert.equal(await separate, 'revision-2', 'no joining in-flight display queries');
    assert.equal(await read(projection), 'revision-1', 'projection results remain shareable');
    assert.equal(await read(signer), 'revision-3', 'never reuse a completed display result');
    assert.equal(await read(signer), 'revision-4', 'two signing reads are independent');
    forgetSharedReads();
    assert.equal(await read(projection), 'revision-5');
  } finally {
    hold.resolve();
    shareReads(false);
  }
});

test('invalidating a pending projection prevents a late reply from filling the new cache', async () => {
  const { shareReads, forgetSharedReads } = await import('../src/transport.ts');
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const fetch = (async (_: unknown, init?: RequestInit) => {
    const { id } = JSON.parse(String(init?.body)) as { id: number };
    const result = ++calls === 1 ? 'old' : 'new';
    if (result === 'old') { started.resolve(); await hold.promise; }
    return Response.json({ jsonrpc: '2.0', id, result });
  }) as typeof globalThis.fetch;
  const transport = new Transport(['https://one.example.test'], { fetch, projectionReads: true, batchSize: 1 });
  const read = () => transport.call('getBalance', ['Vault']).then(({ value }) => value);
  shareReads();
  try {
    const original = read();
    await started.promise;
    forgetSharedReads();
    const current = read();
    await Promise.resolve();
    hold.resolve();
    assert.equal(await original, 'old');
    assert.equal(await current, 'new');
    assert.equal(await read(), 'new');
    assert.equal(calls, 2);
  } finally {
    hold.resolve();
    shareReads(false);
  }
});
