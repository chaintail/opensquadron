import { PublicKey } from "@solana/web3.js";
import type { Address } from "@opensquadron/contracts";
import type { AgentView, McpPrincipal, McpScope } from "@opensquadron/contracts/agentic";
import type { MemberReader } from "../../core/membership.ts";

export class McpAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message); this.status = status; this.code = code;
  }
}

export function address(value: unknown): Address {
  try {
    if (typeof value !== "string" || new PublicKey(value).toBase58() !== value) throw new Error();
    return value;
  } catch { throw new McpAuthError(400, "invalid_request", "A squadron address is required."); }
}

export interface AccessOptions {
  readMember: MemberReader;
  readAgent: (multisig: Address) => Promise<AgentView | null>;
}

/** Authorization reads are projections, never inputs to a human's transaction signature. */
export function createAccess(options: AccessOptions) {
  async function member(key: Address, multisig: Address): Promise<void> {
    let found;
    try { found = await options.readMember(address(multisig), key); }
    catch (error) {
      if (error instanceof McpAuthError) throw error;
      throw new McpAuthError(503, "temporarily_unavailable", "Squadron membership could not be checked.");
    }
    if (!found || found.key !== key) throw new McpAuthError(403, "access_denied", "Your wallet is not a member of this squadron.");
  }
  async function activeAgent(multisig: Address): Promise<void> {
    let agent;
    let permissions;
    try {
      agent = await options.readAgent(multisig);
      if (agent?.state === "active" && agent.multisig === multisig) permissions = await options.readMember(multisig, agent.key);
    } catch { throw new McpAuthError(503, "temporarily_unavailable", "The squadron's agent could not be checked."); }
    if (!agent || agent.state !== "active" || agent.multisig !== multisig || !permissions
      || permissions.key !== agent.key || !permissions.initiate || permissions.vote || permissions.execute) {
      throw new McpAuthError(403, "insufficient_scope", "Write access needs an active agent that can only propose. Reconnect with Read permission only to view this squadron and prepare drafts.");
    }
  }
  async function assertAccess(principal: McpPrincipal, multisig: Address, scope: McpScope): Promise<void> {
    if (!principal.scopes.includes(scope)) throw new McpAuthError(403, "insufficient_scope", "This connection does not have the required permission.");
    await member(principal.key, multisig);
    if (scope === "write") await activeAgent(multisig);
  }
  return { member, activeAgent, assertAccess };
}
