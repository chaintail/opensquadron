/** Transport-independent handler boundary; runtime hosting is exported only by ./server. */
import type { Address } from '@opensquadron/contracts';
import type { McpPrincipal, McpScope, ToolIO, ToolName } from '@opensquadron/contracts/agentic';

/** Kept on the host. Credentials never enter the tool payload or the protocol principal. */
export interface ToolBinding {
  readonly multisig: Address;
  readonly confirmationScope: string;
  assertCurrent(): void;
  recordCall(): void;
}

export interface ToolContext {
  readonly binding?: ToolBinding;
  principal: McpPrincipal;
  signal: AbortSignal;
}

export type ToolResult<N extends ToolName> = {
  structuredContent: ToolIO[N]['output'];
} & (ToolIO[N] extends { meta: infer M } ? { _meta: M } : { _meta?: never });

/** Implementations receive validated contract inputs after scope and membership checks. */
export type ToolHandlers = {
  [N in ToolName]: (input: ToolIO[N]['input'], context: ToolContext) => Promise<ToolResult<N>>;
};

export interface ToolAuthorization {
  assertAccess(principal: McpPrincipal, multisig: Address, scope: McpScope): Promise<void>;
}
