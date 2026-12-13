import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { compileToolContract, ProposalCardSchema, TOOL_NAMES } from '@opensquadron/contracts/agentic';
import type { DraftCard, DraftMeta, McpPrincipal, ToolIO, ToolName } from '@opensquadron/contracts/agentic';
import { HostToolRefusal } from './index.ts';
import type { ToolHandlers } from './index.ts';
import { createMcpToolRegistry } from './server.ts';

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`../../../contracts/fixtures/agentic/${name}.json`, import.meta.url), 'utf8'));
const treasury = await fixture('card-treasury');
const draft: DraftCard = await fixture('card-draft');
const risk = await fixture('card-risk');
const proposal = await fixture('card-proposal');
const multisig: string = treasury.multisig;
const code = 'c'.repeat(32);
const meta: DraftMeta = { 'opensquadron/confirmCode': code, 'opensquadron/draftId': draft.draftId, 'opensquadron/expiresAt': draft.expiresAt };
const principal: McpPrincipal = { key: multisig, mode: 'local', scopes: ['read', 'write'] };
const outputs: Record<ToolName, unknown> = {
  list_squadrons: { squadrons: [] }, get_treasury: treasury,
  get_positions: { multisig, positions: [], observedAt: treasury.observedAt },
  get_exposure: { multisig, navUsd: '0', exposure: [], observedAt: treasury.observedAt },
  list_proposals: { multisig, proposals: [] }, analyze_proposal: proposal,
  get_policies: { multisig, evaluations: [], observedAt: treasury.observedAt },
  check_compliance: risk, simulate_hedge: risk,
  draft_transfer: draft, draft_swap: draft, draft_perp_order: draft,
  submit_proposal: { multisig, outcome: 'openInApp', link: treasury.link },
};
const inputs: Record<ToolName, ToolIO[ToolName]['input']> = {
  list_squadrons: {}, get_treasury: { multisig }, get_positions: { multisig }, get_exposure: { multisig },
  list_proposals: { multisig }, analyze_proposal: { multisig, index: '1' }, get_policies: { multisig },
  check_compliance: { multisig }, simulate_hedge: { multisig, symbol: 'SOL', targetHedgePct: '25' },
  draft_transfer: draft.request.args,
  draft_swap: { multisig, sellMint: 'SOL', buyMint: multisig, sellAmount: '1' },
  draft_perp_order: { multisig, symbol: 'SOL', side: 'short', op: 'open', notionalUsd: '20' },
  submit_proposal: { multisig, draftId: draft.draftId, confirmCode: code },
};
function handlers(): ToolHandlers {
  return Object.fromEntries(TOOL_NAMES.map(name => [name, async () => ({
    structuredContent: structuredClone(outputs[name]), ...(name.startsWith('draft_') ? { _meta: meta } : {}),
  })])) as unknown as ToolHandlers;
}
async function connected(run: (client: Client) => Promise<void>, options: {
  handlers?: ToolHandlers; principal?: McpPrincipal; authorize?: () => Promise<void>;
  presentation?: Parameters<typeof createMcpToolRegistry>[1];
} = {}) {
  const registry = createMcpToolRegistry({ handlers: options.handlers ?? handlers(), assertAccess: options.authorize ?? (async () => {}) }, options.presentation);
  const server = registry.createServer(options.principal ?? principal);
  const client = new Client({ name: 'mcp-01-contract-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try { await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]); await run(client); }
  finally { await Promise.all([client.close(), server.close()]); }
}

test('lists exactly the 13 compiled tools with schemas, annotations and private visibility', async () => {
  await connected(async client => {
    const { tools } = await client.listTools();
    const expected = compileToolContract().map(({ resultMetaSchema: _privateSchema, ...tool }) => tool);
    assert.deepEqual(tools, expected);
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    assert.equal(tools.filter(t => t._meta?.['openai/visibility'] === 'public').length, 12);
    assert.equal(tools.at(-1)?._meta?.['openai/visibility'], 'private');
    assert.equal(tools.at(-1)?._meta?.['openai/widgetAccessible'], true);
    assert(tools.every(t => !('resultMetaSchema' in t)));
  });
});

test('a local recording marks results and errors, strips hosted card metadata and blocks writes before any handler', async () => {
  const notice = 'Offline example. These readings are examples.';
  const descriptions = { analyze_proposal: 'Check the recorded proposal.' };
  let access = 0;
  await connected(async client => {
    assert.ok(client.getInstructions()?.includes(notice));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    assert.ok(tools.every(t => !t._meta?.['openai/outputTemplate'] && !t._meta?.securitySchemes));
    assert.equal(tools.at(-1)?._meta?.['openai/visibility'], 'private');
    const disabled = ['draft_transfer', 'draft_swap', 'draft_perp_order', 'submit_proposal'];
    assert.deepEqual(tools.filter(t => t.title?.startsWith('Unavailable')).map(t => t.name), disabled);
    for (const tool of tools) {
      if (!disabled.includes(tool.name)) {
        assert.match(tool.title!, /Offline example/);
        assert.ok(tool.description?.includes(notice));
        continue;
      }
      assert.match(tool.title!, /Unavailable/);
      const call = await client.callTool({ name: tool.name, arguments: { ...inputs[tool.name as ToolName] } });
      assert.equal(call.isError, true);
      assert.match(JSON.stringify(call.content), /read-only/);
    }
    assert.equal(access, 0);
    const read = await client.callTool({ name: 'get_treasury', arguments: { multisig } });
    assert.deepEqual(read.structuredContent, treasury);
    assert.ok(JSON.stringify(read.content).includes(notice));
    const missed = await client.callTool({ name: 'analyze_proposal', arguments: { multisig, index: '2' } });
    assert.equal(missed.isError, true);
    assert.match(JSON.stringify(missed.content), /recorded proposal/);
    assert.doesNotMatch(JSON.stringify(missed), /private fixture/);
    assert.equal(access, 2);
  }, {
    presentation: { mode: 'local', recording: { notice, descriptions } },
    authorize: async () => { access++; },
    handlers: { ...handlers(), analyze_proposal: async () => { throw new Error('private fixture'); } },
  });
});

test('custom local reads stay distinct from examples and from hosted app resources', async () => {
  await connected(async client => {
    assert.match(client.getInstructions()!, /read-only/);
    const { tools } = await client.listTools();
    assert.doesNotMatch(JSON.stringify(tools), /Offline example|openai\/outputTemplate/);
    for (const name of ['draft_transfer', 'draft_swap', 'draft_perp_order', 'submit_proposal'] as const) {
      assert.equal((await client.callTool({ name, arguments: { ...inputs[name] } })).isError, true);
    }
  }, { presentation: { mode: 'local' } });
  await connected(async client => {
    assert.equal(client.getInstructions(), undefined);
    const { tools } = await client.listTools();
    assert.ok(tools.find(t => t.name === 'get_treasury')?._meta?.['openai/outputTemplate']);
    assert.ok((await client.listResources()).resources.length > 0);
  }, { presentation: 'mcp-app' });
});

test('dispatches all 13 names, validates outputs and keeps confirmation metadata out of model content', async () => {
  await connected(async client => {
    for (const name of TOOL_NAMES) {
      const result = await client.callTool({ name, arguments: { ...inputs[name] } });
      assert.notEqual(result.isError, true, name);
      assert.deepEqual(result.structuredContent, outputs[name]);
      assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), new RegExp(code));
      assert.deepEqual(result._meta, name.startsWith('draft_') ? meta : undefined);
    }
  });
});

test('rejects unknown tools, extra properties, numeric decimals and out-of-range u64 before handlers', async () => {
  let calls = 0;
  const service = handlers();
  service.draft_transfer = async () => { calls++; return { structuredContent: draft, _meta: meta }; };
  await connected(async client => {
    for (const args of [{ ...draft.request.args, amount: 5 }, { ...draft.request.args, surprise: true }, { ...draft.request.args, amount: '1e2' }]) {
      await assert.rejects(client.callTool({ name: 'draft_transfer', arguments: args }), /Arguments do not match/);
    }
    await assert.rejects(client.callTool({ name: 'analyze_proposal', arguments: { multisig, index: '18446744073709551616' } }), /Arguments do not match/);
    await assert.rejects(client.callTool({ name: 'send_transaction', arguments: {} }), /Unknown tool/);
  }, { handlers: service });
  assert.equal(calls, 0);
});

test('checks current membership on every multisig call and fails closed without disclosing provider errors', async () => {
  let membership = true;
  let calls = 0;
  const service = handlers();
  service.get_treasury = async () => { calls++; return { structuredContent: treasury }; };
  await connected(async client => {
    assert.notEqual((await client.callTool({ name: 'get_treasury', arguments: { multisig } })).isError, true);
    membership = false;
    const result = await client.callTool({ name: 'get_treasury', arguments: { multisig } });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /secret-rpc-key/);
  }, { handlers: service, authorize: async () => { if (!membership) throw new Error('secret-rpc-key'); } });
  assert.equal(calls, 1);
});

test('read-only connections cannot submit even if the private tool is called directly', async () => {
  let submits = 0;
  const service = handlers();
  service.submit_proposal = async () => { submits++; throw new Error('must not run'); };
  await connected(async client => {
    assert.equal((await client.callTool({ name: 'submit_proposal', arguments: { ...inputs.submit_proposal } })).isError, true);
    assert.notEqual((await client.callTool({ name: 'draft_transfer', arguments: { ...inputs.draft_transfer } })).isError, true);
  }, { handlers: service, principal: { ...principal, scopes: ['read'] } });
  assert.equal(submits, 0);
});

test('rejects malformed results, undeclared properties and missing draft metadata', async () => {
  for (const invalid of [
    { structuredContent: { ...treasury, navUsd: 12 } },
    { structuredContent: { ...treasury, secret: code } },
    { structuredContent: treasury, _meta: meta },
  ]) {
    const service = handlers();
    service.get_treasury = async () => invalid as never;
    await connected(async client => {
      const result = await client.callTool({ name: 'get_treasury', arguments: { multisig } });
      assert.equal(result.isError, true); assert.doesNotMatch(JSON.stringify(result), new RegExp(code));
    }, { handlers: service });
  }
  const service = handlers();
  service.draft_transfer = async () => ({ structuredContent: draft }) as never;
  await connected(async client => {
    assert.equal((await client.callTool({ name: 'draft_transfer', arguments: { ...inputs.draft_transfer } })).isError, true);
  }, { handlers: service });
});

test('requires every contract implementation at startup', () => {
  const incomplete = handlers();
  delete (incomplete as Partial<ToolHandlers>).get_treasury;
  assert.throws(() => createMcpToolRegistry({ handlers: incomplete, assertAccess: async () => {} }), /Missing MCP handler/);
});

test('only the fixed product refusal vocabulary can reach a tool result', async () => {
  const service = handlers();
  let failure: unknown;
  service.get_treasury = async () => { throw failure; };
  const cases = ['stale', 'incomplete', 'invalidDraft', 'unsupportedTransferMemo', 'unsupportedSwapSlippage',
    'unsupportedVenue', 'noExposure', 'noAdjustment', 'unavailableQuote'] as const;
  await connected(async client => {
    for (const reason of cases) {
      const error = new HostToolRefusal(reason);
      error.message = 'private diagnostic';
      failure = error;
      const result = await client.callTool({ name: 'get_treasury', arguments: { multisig } });
      assert.equal(result.isError, true);
      assert.deepEqual(result.content, [{ type: 'text', text: HostToolRefusal.safeText(error) }]);
      assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
    }
    for (const input of [new Error('private diagnostic'), new HostToolRefusal('constructor' as 'stale'),
      { reason: 'stale', message: 'private diagnostic' }, Object.create(HostToolRefusal.prototype)]) {
      failure = input;
      const result = await client.callTool({ name: 'get_treasury', arguments: { multisig } });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /Check your permissions/);
      assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
    }
  }, { handlers: service });
});

test('wallet draft refusals explain the relevant limit without disclosing request data or creating a link', async () => {
  const service = handlers();
  service.draft_transfer = async () => { throw new HostToolRefusal('unsupportedTransferMemo'); };
  service.draft_swap = async () => { throw new HostToolRefusal('unsupportedSwapSlippage'); };
  await connected(async client => {
    for (const [name, fields, guidance] of [
      ['draft_transfer', { memo: ' Private invoice ' }, /one line.*spaces at either end.*64 characters/],
      ['draft_swap', { maxSlippageBps: 201 }, /0 to 200 whole basis points.*before changing/],
    ] as const) {
      const out = await client.callTool({ name, arguments: { ...inputs[name], ...fields } });
      assert.ok(out.isError && !out.structuredContent && !out._meta);
      assert.match(JSON.stringify(out.content), guidance);
      assert.doesNotMatch(JSON.stringify(out), /Private invoice|201|confirmCode|https?:/);
    }
  }, { handlers: service, presentation: 'mcp-app' });
});

test('proposal analysis presents the full payment before the action list and preserves exact strings and mints', async () => {
  const asset = { mint: multisig, decimals: 6, symbol: 'Pretend dollars' };
  const transfer = { kind: 'transfer' as const, asset, from: proposal.creator, to: multisig, amount: '2.000001' };
  const target = handlers();
  target.analyze_proposal = async () => ({ structuredContent: {
    ...proposal, actions: [{ kind: 'memo', detail: 'Just one' }, transfer, { ...transfer, amount: '7.00' }],
  } });
  await connected(async client => {
    const result = await client.callTool({ name: 'analyze_proposal', arguments: { ...inputs.analyze_proposal } });
    assert.ok(!result.isError);
    const text = result.content as { type: 'text'; text: string }[];
    assert.match(text[0]!.text, /2 transfers to 1 token account/);
    assert.match(text[0]!.text, /9\.000001 mint/);
    assert.match(text[0]!.text, /more than once/);
    assert.doesNotMatch(JSON.stringify(result), /Pretend dollars/);
    assert.ok(text[0]!.text.includes(multisig));
    const parsed = ProposalCardSchema.parse(JSON.parse(text.at(-1)!.text));
    assert.deepEqual(parsed, result.structuredContent);
    const [, first, second] = parsed.actions;
    assert.ok(first?.kind === 'transfer' && second?.kind === 'transfer');
    assert.equal(first.amount, '2.000001');
    assert.equal(second.amount, '7.00');
    assert.equal(first.asset.mint, multisig);
  }, { handlers: target, presentation: 'mcp-app' });
});
