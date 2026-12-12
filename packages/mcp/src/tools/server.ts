/** Contract registration and runtime hosting stay behind @opensquadron/mcp/server. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  AGENTIC_SCHEMAS, McpPrincipalSchema, TOOL_CONTRACT, compileToolContract,
} from '@opensquadron/contracts/agentic';
import type { AgenticSchemaName, McpPrincipal, ToolIO, ToolName } from '@opensquadron/contracts/agentic';
import { appDescriptor, bindAppResources } from './apps.ts';
import { HostToolRefusal } from './index.ts';
import type { ToolAuthorization, ToolBinding, ToolContext, ToolHandlers } from './index.ts';

export interface McpToolOptions extends ToolAuthorization {
  handlers: ToolHandlers;
}

/** Compile once at host startup; create one protocol server per HTTP request or stdio connection. */
export function createMcpToolRegistry(options: McpToolOptions, presentation: 'contract' | 'mcp-app' = 'contract') {
  const compiled = compileToolContract();
  const validator = new AjvJsonSchemaValidator();
  const descriptors: Tool[] = compiled.map(({ resultMetaSchema: _privateSchema, ...tool }) => tool as Tool);
  const apps = presentation === 'mcp-app';
  const tools = apps ? descriptors.map(appDescriptor) : descriptors;
  const entries = new Map(compiled.map((tool, i) => {
    const entry = TOOL_CONTRACT.tools[i]!;
    if (typeof options.handlers[tool.name] !== 'function') throw new Error(`Missing MCP handler: ${tool.name}`);
    return [tool.name, {
      entry,
      input: validator.getValidator(tool.inputSchema),
      output: validator.getValidator<Record<string, unknown>>(tool.outputSchema),
      meta: tool.resultMetaSchema ? validator.getValidator<Record<string, unknown>>(tool.resultMetaSchema) : undefined,
    }];
  }));

  function createServer(identity: McpPrincipal, access?: ToolBinding): Server {
    const binding = access ? Object.freeze({ ...access }) : undefined;
    // Copy caller-owned identity so a later request cannot mutate another request's authorization.
    const principal = McpPrincipalSchema.parse(identity) as McpPrincipal;
    const server = new Server({ name: 'opensquadron', version: TOOL_CONTRACT.version }, { capabilities: { tools: {}, ...(apps && { resources: {} }) } });
    if (apps) bindAppResources(server);
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: structuredClone(tools) }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      const tool = entries.get(request.params.name as ToolName);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool.');
      const args = request.params.arguments ?? {};
      if (!tool.input(args).valid || !AGENTIC_SCHEMAS[tool.entry.input as AgenticSchemaName].safeParse(args).success) {
        throw new McpError(ErrorCode.InvalidParams, 'Arguments do not match the tool contract.');
      }
      try {
        if (!principal.scopes.includes(tool.entry.scope)) throw new Error('Permission required');
        const target = 'multisig' in args ? args.multisig as string : binding?.multisig;
        if (binding && target !== binding.multisig) throw new Error('Outside consent');
        if (target !== undefined) await options.assertAccess(principal, target, tool.entry.scope);
        binding?.recordCall();
        const context: ToolContext = { principal: structuredClone(principal), signal: extra.signal, ...(binding && { binding }) };
        // The name/input association was checked against TOOL_SCHEMAS by the contract compiler.
        const handler = options.handlers[tool.entry.name] as (
          input: ToolIO[ToolName]['input'], context: ToolContext,
        ) => Promise<{ structuredContent: unknown; _meta?: unknown }>;
        const result = await handler(args as ToolIO[ToolName]['input'], context);
        binding?.assertCurrent();
        if (binding && result.structuredContent && typeof result.structuredContent === 'object'
          && 'multisig' in result.structuredContent && result.structuredContent.multisig !== binding.multisig) {
          throw new Error('Unexpected squadron');
        }
        const output = tool.output(result.structuredContent);
        if (!output.valid || !AGENTIC_SCHEMAS[tool.entry.output as AgenticSchemaName].safeParse(result.structuredContent).success) {
          throw new Error('Invalid tool output');
        }
        const meta = tool.meta?.(result._meta);
        if (tool.meta ? !meta?.valid : result._meta !== undefined) throw new Error('Invalid tool metadata');
        return {
          content: [{ type: 'text', text: JSON.stringify(output.data) }],
          structuredContent: output.data,
          ...(meta?.valid ? { _meta: meta.data } : {}),
        };
      } catch (error) {
        // Provider and authorization exceptions may contain RPC credentials, tokens or confirm codes.
        return { isError: true, content: [{ type: 'text', text: HostToolRefusal.safeText(error) ?? 'This tool call could not be completed. Check your permissions and try again.' }] };
      }
    });
    return server;
  }
  return { createServer };
}

export function createMcpToolServer(options: McpToolOptions & { principal: McpPrincipal }): Server {
  return createMcpToolRegistry(options).createServer(options.principal);
}
