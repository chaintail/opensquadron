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

/** Safe, closed reasons from hosted product services. Exception messages are never forwarded. */
const refusalText = {
  stale: "The data is out of date. Refresh it and try again.",
  incomplete: "Some account data is missing. Try again when the full reading is available.",
  invalidDraft: "Review the vault, token and amount before requesting a new draft.",
  unsupportedTransferMemo: "Use one line of readable text with no spaces at either end. The memo limit is 64 characters. Emoji can count as more than one.",
  unsupportedSwapSlippage: "A wallet swap draft supports 0 to 200 whole basis points (up to 2%). Ask the requester before changing the limit.",
  unsupportedVenue: "This venue is unavailable for the requested action.",
  noExposure: "There is no matching exposure to hedge.",
  noAdjustment: "The current position needs no adjustment.",
  unavailableQuote: "A current quote is unavailable. Request a new quote before continuing.",
} as const;
export type HostToolReason = keyof typeof refusalText;

export class HostToolRefusal extends Error {
  readonly #reason: HostToolReason;
  constructor(reason: HostToolReason) {
    super("The tool cannot complete this request.");
    this.#reason = reason;
  }

  static safeText(error: unknown): string | null {
    if (!error || typeof error !== "object" || !(#reason in error)) return null;
    const reason = error.#reason;
    return typeof reason === "string" && Object.hasOwn(refusalText, reason) ? refusalText[reason] : null;
  }
}

export { displayAction } from './payments.ts';
export { proposalTitle } from './proposal.ts';
