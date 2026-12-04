/** In-process acceptance instrument, imported only by tests and the opt-in live check. */
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TreasuryCardSchema, TOOL_NAMES } from '@opensquadron/contracts/agentic';
import type { McpPrincipal } from '@opensquadron/contracts/agentic';
import { createMcpToolRegistry } from '@opensquadron/mcp/server';
import type { ToolHandlers, ToolAuthorization } from '@opensquadron/mcp';

export async function treasuryAcceptance(options: ToolAuthorization & { handlers: ToolHandlers; principal: McpPrincipal; multisig: string }) {
  const registry = createMcpToolRegistry(options);
  const server = registry.createServer(options.principal);
  const client = new Client({ name: 'mcp01-treasury-acceptance', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    assert.equal(tools.filter(t => t._meta?.['openai/visibility'] !== 'private').length, 12);
    const result = await client.callTool({ name: 'get_treasury', arguments: { multisig: options.multisig } });
    assert.notEqual(result.isError, true);
    const treasury = TreasuryCardSchema.parse(result.structuredContent);
    assert.equal(treasury.multisig, options.multisig);
    return { tools: tools.length, modelVisibleTools: 12, treasury };
  } finally { await Promise.all([client.close(), server.close()]); }
}
