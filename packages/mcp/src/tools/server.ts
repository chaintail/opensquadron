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
import { displayAction } from './payments.ts';
import { proposalTitle } from './proposal.ts';
import type { ToolAuthorization, ToolBinding, ToolContext, ToolHandlers } from './index.ts';

export interface McpToolOptions extends ToolAuthorization {
  handlers: ToolHandlers;
}

/** Supplied by an offline dataset so clients can distinguish it from a current reading. */
export interface LocalRecording {
  notice: string;
  descriptions: Partial<Record<ToolName, string>>;
}

type Presentation = 'contract' | 'mcp-app' | { mode: 'local'; recording?: LocalRecording };
const readOnly = 'This local connection is read-only. It cannot draft or submit proposals.';

// Hosted drafts carry read scope because preparing one makes no transaction.
// The local reader has neither a live simulation nor a wallet review flow.
const localReads = new Set<string>([
  'list_squadrons', 'get_treasury', 'get_positions', 'get_exposure', 'list_proposals',
  'analyze_proposal', 'get_policies', 'check_compliance', 'simulate_hedge',
] satisfies ToolName[]);

export function isLocalRead(name: string): boolean {
  return localReads.has(name);
}

function localDescriptor(tool: Tool, index: number, recording?: LocalRecording): Tool {
  const { scope, name, visibility } = TOOL_CONTRACT.tools[index]!;
  const available = scope === 'read' && isLocalRead(name);
  const title = [!available ? 'Unavailable' : recording ? 'Offline example' : '', tool.title ?? name].filter(Boolean).join(' · ');
  const description = !available ? readOnly : recording
    ? [recording.notice, recording.descriptions[name] ?? tool.title ?? name].join(' ')
    : tool.description;
  // Local transports offer neither an OAuth flow nor the hosted app's card resources.
  return { ...tool, title, description, annotations: { ...tool.annotations, title }, _meta: { 'openai/visibility': visibility } };
}

/** Compile once at host startup; create one protocol server per HTTP request or stdio connection. */
export function createMcpToolRegistry(options: McpToolOptions, presentation: Presentation = 'contract') {
  const compiled = compileToolContract();
  const validator = new AjvJsonSchemaValidator();
  const descriptors: Tool[] = compiled.map(({ resultMetaSchema: _privateSchema, ...tool }) => tool as Tool);
  const apps = presentation === 'mcp-app';
  const local = typeof presentation === 'object' && presentation.mode === 'local';
  const recording = local && presentation.recording ? structuredClone(presentation.recording) : undefined;
  const tools = apps ? descriptors.map(appDescriptor) : local
    ? descriptors.map((tool, index) => localDescriptor(tool, index, recording)) : descriptors;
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
    const server = new Server({ name: 'opensquadron', version: TOOL_CONTRACT.version }, {
      capabilities: { tools: {}, ...(apps && { resources: {} }) },
      ...(local && { instructions: [recording?.notice, readOnly].filter(Boolean).join(' ') }),
    });
    if (apps) bindAppResources(server);
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: structuredClone(tools) }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      const tool = entries.get(request.params.name as ToolName);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool.');
      // Enforce local mode before authorization or dispatch, even for an overly broad principal.
      if (local && (tool.entry.scope !== 'read' || !isLocalRead(tool.entry.name))) {
        return { isError: true, content: [{ type: 'text', text: readOnly }] };
      }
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
        const parsed = AGENTIC_SCHEMAS[tool.entry.output as AgenticSchemaName].safeParse(result.structuredContent);
        if (!output.valid || !parsed.success) {
          throw new Error('Invalid tool output');
        }
        const meta = tool.meta?.(result._meta);
        if (tool.meta ? !meta?.valid : result._meta !== undefined) throw new Error('Invalid tool metadata');
        // Preserve the validated action list in order. A proposal's memo and
        // token aliases are neither a payment summary nor evidence of ownership.
        const card = tool.entry.name === 'analyze_proposal' ? parsed.data as ToolIO['analyze_proposal']['output'] : undefined;
        const content = card ? { ...card, actions: card.actions.map(displayAction) } : output.data;
        const title = card?.actions.some(a => a.kind === 'transfer')
          ? proposalTitle(card.actions, card.proposalKind) : undefined;
        return {
          content: [
            ...(recording ? [{ type: 'text' as const, text: recording.notice }] : []),
            ...(title ? [{ type: 'text' as const, text: title }] : []),
            { type: 'text', text: JSON.stringify(content) },
          ],
          structuredContent: content,
          ...(meta?.valid ? { _meta: meta.data } : {}),
        };
      } catch (error) {
        // Provider and authorization exceptions may contain RPC credentials, tokens or confirm codes.
        if (recording) {
          const hint = recording.descriptions[tool.entry.name] ?? '';
          return { isError: true, content: [{ type: 'text', text: `This request is unavailable in the offline example. ${hint}`.trim() }] };
        }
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
