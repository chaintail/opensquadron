import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TOOL_NAMES } from '@opensquadron/contracts/agentic';
import type { McpPrincipal } from '@opensquadron/contracts/agentic';
import { McpAuthError } from '../auth/access.ts';
import { createMcpEndpoint } from './index.ts';
import type { McpEndpointOptions } from './index.ts';
import { contractTreasury, proofHandlers, withEndpoint } from './test-support.ts';

const multisig: string = contractTreasury.multisig;
const identity: McpPrincipal = { key: multisig, mode: 'local', scopes: ['read'] };
const options = (overrides: Partial<McpEndpointOptions> = {}): McpEndpointOptions => ({
  origin: 'https://treasury.example', challenge: 'Bearer realm="opensquadron"',
  authenticate: async header => { if (header !== 'Bearer proof-token') throw new McpAuthError(401, 'invalid_token', 'Denied'); return identity; },
  assertAccess: async () => {}, handlers: proofHandlers({ get_treasury: async () => ({ structuredContent: contractTreasury }) }),
  ...overrides,
});
const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const call = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_treasury', arguments: { multisig } } };

test('stateless HTTP initializes, lists 13 tools, serves treasury and accepts notifications without a session', async () => {
  await withEndpoint(createMcpEndpoint(options()), async send => {
    const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mcp01-http', version: '1' },
    } });
    assert.equal(init.status, 200); assert(init.body.result.capabilities.tools);
    assert.equal(init.headers['mcp-session-id'], undefined);
    const listed = await send(list);
    assert.deepEqual(listed.body.result.tools.map((t: { name: string }) => t.name), TOOL_NAMES);
    assert.equal(listed.headers['mcp-session-id'], undefined);
    const result = await send(call);
    assert.deepEqual(result.body.result.structuredContent, contractTreasury);
    assert.equal(result.headers['cache-control'], 'no-store');
    const notification = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notification.status, 202); assert.equal(notification.body, null);
    // A fresh request has no initialization state and requires no session token.
    assert.equal((await send(list)).body.result.tools.length, 13);
  });
});

test('authentication covers initialization and listing and credentials never reach errors', async () => {
  let invocations = 0;
  await withEndpoint(createMcpEndpoint(options({ authenticate: async () => { invocations++; throw new Error('secret-key'); } })), async send => {
    for (const body of [list, call, { jsonrpc: '2.0', id: 1, method: 'initialize' }]) {
      const response = await send(body);
      assert.equal(response.status, 401);
      assert.equal(response.headers['www-authenticate'], 'Bearer realm="opensquadron"');
      assert.doesNotMatch(JSON.stringify(response.body), /secret-key/);
    }
  });
  assert.equal(invocations, 3);
});

test('rejects cross-origin requests, methods without sessions, malformed bodies and invalid protocol headers', async () => {
  await withEndpoint(createMcpEndpoint(options()), async send => {
    assert.equal((await send(list, { headers: { Origin: 'https://attacker.example' } })).status, 403);
    assert.equal((await send(list, { headers: { Origin: 'https://treasury.example' } })).status, 200);
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await send(undefined, { method });
      assert.equal(response.status, 405); assert.equal(response.headers.allow, 'POST');
    }
    assert.equal((await send(undefined, { raw: '{' })).status, 400);
    assert.equal((await send(undefined, { raw: '{"large":"' + 'x'.repeat(65536) + '"}' })).status, 413);
    assert.equal((await send(list, { headers: { Accept: 'application/json' } })).status, 406);
    assert.equal((await send(list, { headers: { 'MCP-Protocol-Version': 'invalid' } })).status, 400);
    assert.equal((await send(list, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal((await send([{ ...list, id: 4 }, { ...list, id: 5 }])).status, 400);
  });
});

test('simultaneous requests with identical IDs keep identities and authorization separate', async () => {
  const seen: string[] = [];
  const otherKey = '11111111111111111111111111111111';
  await withEndpoint(createMcpEndpoint(options({
    authenticate: async header => ({ ...identity, key: header === 'Bearer second-token' ? otherKey : identity.key }),
    assertAccess: async principal => { seen.push(principal.key); if (principal.key === otherKey) throw new Error('Not a member'); },
  })), async send => {
    const [allowed, denied] = await Promise.all([send(call), send(call, { headers: { Authorization: 'Bearer second-token' } })]);
    assert.notEqual(allowed.body.result.isError, true); assert.equal(denied.body.result.isError, true);
    assert.equal(allowed.body.id, 3); assert.equal(denied.body.id, 3);
  });
  assert.deepEqual(new Set(seen), new Set([identity.key, otherKey]));
});
