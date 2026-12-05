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
