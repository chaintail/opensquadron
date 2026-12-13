/** The hosted protocol presentation. The schema and offline contract stay unchanged. */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ErrorCode, ListResourcesRequestSchema, McpError, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { cardResources } from '../cards/server.ts';

const mimeType = 'text/html;profile=mcp-app';
const descriptions = new Map([
  ['draft_transfer', 'Prepare a proposed transfer from a squadron vault. The member checks the recipient and amount in OpenSquadron before signing.'],
  ['draft_swap', 'Prepare a vault swap for wallet review. The member must review a fresh quote, minimum received and fees in OpenSquadron.'],
  ['draft_perp_order', 'Prepare a request to open or close a perpetual position. The member must verify the position, market and current terms in OpenSquadron.'],
]);

export function appDescriptor(tool: Tool): Tool {
  const meta = tool._meta ?? {};
  const uri = meta['openai/outputTemplate'];
  const visibility = meta['openai/visibility'] === 'private' ? ['app'] : ['model', 'app'];
  const description = descriptions.get(tool.name);
  return {
    ...tool,
    ...(description && { description: description + ' This draft creates no transaction. Use the returned simulation status and expiry.' }),
    _meta: { ...meta, ui: { ...(typeof uri === 'string' && { resourceUri: uri }), visibility } },
  };
}

/** Resolve only the immutable UI resources. Tool output, authorizations and wallet data never enter the HTML. */
export function bindAppResources(server: Server): void {
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: cardResources().map(({ uri, name }) => ({ uri, name, mimeType })),
  }));
  server.setRequestHandler(ReadResourceRequestSchema, request => {
    const card = cardResources().find(c => c.uri === request.params.uri);
    if (!card) throw new McpError(ErrorCode.InvalidParams, 'Unknown OpenSquadron card.');
    const { uri, text, _meta } = card;
    return { contents: [{
      uri, mimeType, text,
      _meta: { ..._meta, ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } } },
    }] };
  });
}
