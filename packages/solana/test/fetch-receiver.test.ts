import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolanaRpc } from '../src/index.ts';

const KEY = '11111111111111111111111111111111';

test('the default fetch is called unbound, as a browser window requires', async () => {
  const original = globalThis.fetch;
  const receivers: unknown[] = [];
  // Stands in for a browser's fetch: any receiver but the global is an "Illegal invocation".
  globalThis.fetch = function (this: unknown, _input: unknown, init?: RequestInit) {
    receivers.push(this);
    if (this !== undefined && this !== globalThis) return Promise.reject(new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation"));
    const id = (JSON.parse(String(init?.body)) as { id: number }).id;
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { context: { slot: 7 }, value: null } })));
  } as typeof fetch;
  try {
    const rpc = new SolanaRpc(['http://127.0.0.1:8899'], { retries: 0 });
    assert.equal(await rpc.getAccount(KEY), null);
    assert.ok(receivers.length > 0);
    for (const r of receivers) assert.ok(r === undefined || r === globalThis);
  } finally {
    globalThis.fetch = original;
  }
});
