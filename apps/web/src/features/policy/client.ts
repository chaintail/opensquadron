import type { Address } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import type { MemberFetch } from "../connect/memberSession.ts";
import type { Approval, PendingPolicy, Signature, Status } from "./protocol.ts";

/** A general 404 is never evidence that a policy is absent. */
export class PolicyUnavailable extends Error {
  readonly notOffered: boolean;
  constructor(code: unknown) {
    super("The policy service is unavailable.");
    this.notOffered = code === "AGENT_NOT_OFFERED";
  }
}

export class PolicyProblem extends Error {
  readonly uncertain: boolean;
  readonly retry: boolean;
  constructor(message: string, uncertain = false, retry = false) {
    super(message);
    this.name = "PolicyProblem";
    this.uncertain = uncertain;
    this.retry = retry;
  }
}

export interface AgentReads {
  key?: Address;
  lastRunId?: string;
  hash?: string;
  version?: number;
  approval?: Status;
  pending?: PendingPolicy["approval"] | null;
  summary?: Record<string, unknown>;
}

export interface PolicyClient {
  read(multisig: Address, signal?: AbortSignal): Promise<Policy | null>;
  write(multisig: Address, policy: Policy, member: MemberFetch, signal?: AbortSignal): Promise<Policy>;
  agentReads(multisig: Address, signal?: AbortSignal): Promise<AgentReads | null>;
}

export interface PolicyHost extends PolicyClient {
  runHash(multisig: Address, runId: string, member: MemberFetch, signal?: AbortSignal): Promise<string>;
  pending(multisig: Address, signal?: AbortSignal): Promise<PendingPolicy | null>;
  endorse(multisig: Address, signature: Signature, member: MemberFetch, signal?: AbortSignal): Promise<Approval>;
}

let fixture: PolicyClient | null = null;

/** Only the isolated Swap test page supplies an alternate reader. Never used to authorize a write. */
export function setPolicyClient(client: PolicyClient | null): void {
  if (!import.meta.env?.DEV) throw new Error("Test-only policy reader");
  fixture = client;
}

export function fixtureReader(): PolicyClient | null {
  return import.meta.env?.DEV ? fixture : null;
}
