/** Local MCP acceptance. Explicit opt-in required for the public chain read. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_NAMES, TreasuryCardSchema, ProposalCardSchema } from '@opensquadron/contracts/agentic';
import { OFFLINE_NOTICE } from '@opensquadron/mcp/server';
import { checkCard } from './card.mjs';

const modes = ['--offline', '--public-read'];
const mode = process.argv[2];
if (process.argv.length !== 3 || !modes.includes(mode)) {
  throw new Error('Usage: node tools/gates/mcp1/check.mjs --offline | --public-read');
}

const started = performance.now();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function check(transport, publicSquadron) {
  const client = new Client({ name: 'opensquadron-integration', version: '1' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    const visible = tools.filter(t => t._meta?.['openai/visibility'] !== 'private');
    assert.equal(visible.length, 12);
    assert.ok(!visible.some(t => t.name === 'submit_proposal'));
    assert.equal(tools.filter(t => t.title?.startsWith('Unavailable')).length, 4);
    assert.ok(tools.every(t => !t._meta?.['openai/outputTemplate']));
    const read = async (name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      assert.notEqual(reply.isError, true, name + ' did not return a verified response');
      if (!publicSquadron) assert.ok(JSON.stringify(reply.content).includes(OFFLINE_NOTICE));
      return reply.structuredContent;
    };
    const multisig = publicSquadron ?? (await read('list_squadrons', {})).squadrons[0].multisig;
    const card = TreasuryCardSchema.parse(await read('get_treasury', { multisig }));
    assert.equal(card.multisig, multisig);
    if (publicSquadron) {
      assert.equal(card.link, 'https://app.opensquadron.com/s/' + multisig);
    } else {
      assert.ok(card.link.startsWith('urn:opensquadron:example:'));
      const proposals = await read('list_proposals', { multisig });
      assert.ok(proposals.proposals.some(row => row.index === '6'));
      const proposal = ProposalCardSchema.parse(await read('analyze_proposal', { multisig, index: '6' }));
      assert.equal(proposal.index, '6');
      await read('simulate_hedge', { multisig, symbol: 'SOL', targetHedgePct: '36.4' });
      const denied = await client.callTool({ name: 'draft_transfer',
        arguments: { multisig, mint: 'SOL', amount: '0.125000001', to: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU' } });
      assert.ok(denied.isError && !denied.structuredContent && !denied._meta);
      assert.match(JSON.stringify(denied.content), /read-only/);
      console.log('ok offline draft refused without an actionable link');
    }
    return { tools: tools.length, modelVisible: visible.length, observedAt: card.observedAt, treasuryHash: digest(card), card };
  } finally { await client.close(); }
}

const local = () => check(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../../../packages/mcp/src/local/cli.ts', import.meta.url)), '--stdio'],
  env: { PATH: dirname(process.execPath) },
  stderr: 'pipe',
}));
const { card, ...proof } = mode === '--public-read'
  ? await (await import('./read.mjs')).publicRead(check) : await local();
const render = await checkCard(card);
const receipt = { mode, ...proof, render, elapsedMs: Math.round(performance.now() - started),
  limitations: 'Local client and isolated card host. No hosted OAuth, private policies, wallet, signing or hosted ChatGPT session.' };
process.stdout.write(JSON.stringify(receipt) + '\n');
console.log('✔ ' + basename(process.argv[1]) + ' catalog, structured result and isolated treasury card');
