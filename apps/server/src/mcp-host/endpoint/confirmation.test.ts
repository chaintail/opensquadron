import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CARD_TEMPLATES } from '@opensquadron/contracts/agentic';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { AgentView, DraftCard, McpPrincipal } from '@opensquadron/contracts/agentic';
import type { CoreServices } from '../../core/index.ts';
import { loadConfig } from '../../core/index.ts';
import { Store } from '../../core/store.ts';
import { Auth } from '../../core/auth.ts';
import { createMcpAuth } from '../auth/index.ts';
import { createAuthenticatedMcpEndpoint } from './index.ts';
import type { McpServices } from './handlers.ts';
import { proofHandlers, withEndpoint } from './test-support.ts';

const original: DraftCard = JSON.parse(await readFile(new URL('../../../../../packages/contracts/fixtures/agentic/card-draft.json', import.meta.url), 'utf8'));

test('HTTP draft capabilities gate submission, reject replay and preserve the wallet fallback when an agent pauses', async () => {
  const now = original.observedAt;
  // The core config's port is unused: this instrument binds only a Unix socket.
  const config = loadConfig({ PORT: '1', DATABASE_PATH: ':memory:', SIWS_ORIGIN: 'https://treasury.example' });
  const store = new Store(':memory:');
  const principal: McpPrincipal = { key: original.multisig, mode: 'local', scopes: ['read', 'write'] };
  const agentKey = '11111111111111111111111111111111';
  let active = true;
  let member = true;
  let sends = 0;
  const readMember = async (_multisig: string, key: string) => member || key === agentKey
    ? { key, initiate: true, vote: key !== agentKey, execute: key !== agentKey } : null;
  const core: CoreServices = { config, store, auth: new Auth(config, store, readMember, () => now) };
  const auth = createMcpAuth(core, {
    issuer: 'https://treasury.example', cookieKeys: [randomBytes(32).toString('hex')], now: () => now, readMember,
    readAgent: async () => ({ multisig: original.multisig, key: agentKey, state: active ? 'active' : 'paused' }) as AgentView,
  });
  let calls = 0;
  let current = true;
  const other = 'So11111111111111111111111111111111111111112';
  const row = { multisig: original.multisig, threshold: 2, memberCount: 3, pendingCount: 0, health: 'ok' as const };
  const services: McpServices = {
    ...proofHandlers(),
    list_squadrons: async () => ({ structuredContent: { squadrons: [row, { ...row, multisig: other }] } }),
    draft_transfer: async input => ({ ...original, request: { tool: 'draft_transfer', args: input } }),
    draft_swap: async input => ({ ...original, request: { tool: 'draft_swap', args: input } }),
    draft_perp_order: async input => ({ ...original, request: { tool: 'draft_perp_order', args: input } }),
    submitProposal: async request => {
      assert.deepEqual(request, original.request); sends++;
      return { outcome: 'proposed', multisig: original.multisig, index: '1', link: original.link };
    },
  };
  const router = createAuthenticatedMcpEndpoint({
    auth: { ...auth, connection: async () => ({ principal, binding: {
      multisig: original.multisig, confirmationScope: 'fixture-grant',
      assertCurrent() { if (!current) throw new Error('Connection expired'); },
      recordCall() { if (!current) throw new Error('Connection expired'); calls++; },
    } }) }, services, readMember, origin: 'https://treasury.example',
  });
  try {
    await withEndpoint(router, async send => {
      let id = 0;
      const call = async (name: string, args: unknown) => (await send({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).body.result;
      const rpc = async (method: string, params?: unknown) =>
        (await send({ jsonrpc: '2.0', id: ++id, method, params })).body;
      const init = await rpc('initialize', {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ui-host', version: '1' },
      });
      assert.deepEqual(init.result.capabilities.resources, {});
      const tools: Tool[] = (await rpc('tools/list')).result.tools;
      const templates = new Set(Object.values(CARD_TEMPLATES));
      const advertised = new Set();
      for (const tool of tools) {
        const meta = tool._meta!;
        const ui = meta.ui as { resourceUri?: string; visibility: string[] };
        const submit = tool.name === 'submit_proposal';
        assert.deepEqual(ui.visibility, submit ? ['app'] : ['model', 'app']);
        assert.equal(ui.resourceUri, meta['openai/outputTemplate']);
        if (ui.resourceUri) advertised.add(ui.resourceUri);
        if (tool.name.startsWith('draft_')) {
          assert.equal(ui.resourceUri, CARD_TEMPLATES.draft);
          assert.match(tool.description!, /OpenSquadron/);
          assert.match(tool.description!, /simulation status and expiry/);
        }
      }
      assert.deepEqual(advertised, templates);
      const resources: { uri: string; mimeType: string }[] = (await rpc('resources/list')).result.resources;
      assert.equal(resources.length, templates.size);
      assert.deepEqual(new Set(resources.map(r => r.uri)), templates);
      for (const r of resources) {
        assert.equal(r.mimeType, 'text/html;profile=mcp-app');
        const read = (await rpc('resources/read', { uri: r.uri })).result;
        assert.equal(read.contents.length, 1);
        const card = read.contents[0];
        assert.equal(card.uri, r.uri);
        assert.equal(card.mimeType, r.mimeType);
        assert.deepEqual(card._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
        assert.equal(card._meta.ui.prefersBorder, false);
        assert.equal(card._meta['openai/widgetPrefersBorder'], false);
        assert.match(card.text, /ui\/initialize/);
        assert(!card.text.includes(original.multisig));
        assert(Buffer.byteLength(card.text) <= 300000);
      }
      assert.equal((await rpc('resources/read', { uri: 'ui://opensquadron/other.html' })).error.code, -32602);
      assert.equal(calls, 0);
      assert.deepEqual((await call('list_squadrons', {})).structuredContent, { squadrons: [row] });
      assert.equal(calls, 1);
      const outside = await call('draft_transfer', { ...original.request.args, multisig: other });
      assert.equal(outside.isError, true);
      assert.equal(calls, 1);
      const first = await call('draft_transfer', original.request.args);
      assert.notEqual(first.isError, true);
      const code = first._meta['opensquadron/confirmCode'];
      assert.doesNotMatch(JSON.stringify([first.content, first.structuredContent]), new RegExp(code));
      assert.notEqual(first.structuredContent.draftId, original.draftId);
      const input = { multisig: original.multisig, draftId: first.structuredContent.draftId, confirmCode: code };
      const bad = await call('submit_proposal', { ...input, confirmCode: 'x'.repeat(32) });
      assert.equal(bad.isError, true); assert.equal(sends, 0);
      const results = await Promise.all([call('submit_proposal', input), call('submit_proposal', input)]);
      assert.equal(results.filter(r => r.isError === true).length, 1);
      assert.equal(results.filter(r => r.structuredContent?.outcome === 'proposed').length, 1);
      assert.equal(sends, 1);
      const next = await call('draft_transfer', original.request.args);
      active = false;
      const fallback = await call('submit_proposal', { multisig: original.multisig,
        draftId: next.structuredContent.draftId, confirmCode: next._meta['opensquadron/confirmCode'] });
      assert.equal(fallback.structuredContent.outcome, 'openInApp'); assert.equal(sends, 1);
      member = false;
      const denied = await call('draft_transfer', original.request.args);
      assert.equal(denied.isError, true);
      assert.equal((await call('list_squadrons', {})).isError, true);
      member = true;
      current = false;
      assert.equal((await call('list_squadrons', {})).isError, true);
    });
  } finally { store.close(); }
});
