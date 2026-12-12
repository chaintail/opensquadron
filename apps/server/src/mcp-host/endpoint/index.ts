import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MCP_ENDPOINT_PATH, McpPrincipalSchema } from '@opensquadron/contracts/agentic';
import type { McpPrincipal } from '@opensquadron/contracts/agentic';
import { createMcpToolRegistry } from '@opensquadron/mcp/server';
import type { ToolBinding } from '@opensquadron/mcp';
import type { McpToolOptions } from '@opensquadron/mcp/server';
import { McpAuthError } from '../auth/access.ts';
import type { createMcpAuth } from '../auth/index.ts';
import type { MemberReader } from '../../core/membership.ts';
import { createConfirmedToolHandlers } from './handlers.ts';
import type { McpServices } from './handlers.ts';

export { createReadToolHandlers } from './read.ts';
export { createConfirmedToolHandlers } from './handlers.ts';
export type { McpServices } from './handlers.ts';

export interface McpEndpointOptions extends McpToolOptions {
  /** Verified by OAuth or the local token provider on every POST, including initialization. */
  authenticate(header: string | undefined): Promise<McpPrincipal | { principal: McpPrincipal; binding: ToolBinding }>;
  /** Trusted configured origin. Request Host/Forwarded headers never define the allowed origin. */
  origin: string;
  /** Protected-resource challenge supplied by the OAuth host, or a local bearer challenge. */
  challenge: string;
}

/** Production composition with MCP-02's capability checks and current membership on every call. */
export function createAuthenticatedMcpEndpoint(options: {
  auth: Pick<ReturnType<typeof createMcpAuth>, 'connection' | 'challenge' | 'draftResult' | 'submitConfirmed'>;
  services: McpServices;
  readMember: MemberReader;
  origin: string;
}) {
  return createMcpEndpoint({
    origin: options.origin, challenge: options.auth.challenge,
    authenticate: header => options.auth.connection(header),
    handlers: createConfirmedToolHandlers(options.auth, options.services),
    async assertAccess(principal, multisig, scope) {
      if (!principal.scopes.includes(scope)) throw new McpAuthError(403, 'insufficient_scope', 'Permission is required.');
      const member = await options.readMember(multisig, principal.key);
      if (!member || member.key !== principal.key) throw new McpAuthError(403, 'access_denied', 'Squadron membership is required.');
      // submitConfirmed checks the agent after consuming the capability, preserving its wallet fallback.
    },
  });
}

/** Mount at '/' before notFound. No session map, shared transport or process-global principal. */
export function createMcpEndpoint(options: McpEndpointOptions) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || !['https:', 'http:'].includes(origin.protocol)) throw new Error('Expected an MCP origin');
  const registry = createMcpToolRegistry(options, 'mcp-app');
  const router = express.Router();
  router.use(MCP_ENDPOINT_PATH, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.get('origin') !== undefined && req.get('origin') !== options.origin) {
      res.status(403).json({ error: 'access_denied' }); return;
    }
    next();
  });
  router.post(MCP_ENDPOINT_PATH, async (req, res, next) => {
    try {
      const session = await options.authenticate(req.get('authorization'));
      if ('principal' in session) {
        res.locals.mcpBinding = session.binding;
        res.locals.mcpPrincipal = McpPrincipalSchema.parse(session.principal);
      } else {
        res.locals.mcpPrincipal = McpPrincipalSchema.parse(session);
      }
      next();
    } catch (error) {
      const status = error instanceof McpAuthError ? error.status : 401;
      res.setHeader('WWW-Authenticate', options.challenge);
      res.status(status).json({ error: status === 401 ? 'invalid_token' : 'access_denied' });
    }
  }, express.json({ limit: '64kb', strict: true }), async (req, res) => {
    if (Array.isArray(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one MCP message per request.' } });
      return;
    }
    const server = registry.createServer(res.locals.mcpPrincipal as McpPrincipal, res.locals.mcpBinding as ToolBinding | undefined);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    // Register before handing off: JSON replies and notifications can close immediately.
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void server.close().catch(() => {});
    };
    res.once('close', close);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'The MCP request could not be completed.' } });
      else res.end();
      close();
    }
  });
  router.all(MCP_ENDPOINT_PATH, (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST for this stateless endpoint.' } });
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const status = error && typeof error === 'object' && 'status' in error && error.status === 413 ? 413 : 400;
    res.status(status).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'The MCP request body is invalid.' } });
  };
  router.use(errors);
  return router;
}
