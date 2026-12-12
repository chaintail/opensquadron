/** Mirrors the local AG-2/AG-16 route envelopes. The signed policy itself uses the contract schema. */
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { AgentViewSchema, PolicySchema } from "@opensquadron/contracts/agentic";
import type { Policy } from "@opensquadron/contracts/agentic";
import { canonicalJson, checkPolicy, policyShapeProblems } from "@opensquadron/policy";
import { isAddress } from "../../app/address.ts";
import { PolicyProblem } from "./client.ts";
import type { AgentReads, PolicyHost } from "./client.ts";

export type Signature = Pick<Policy, "hash" | "signedBy" | "sig">;
type Binding = { policyHash: string; version: number };
export type Approval = Binding & {
  state: "approved" | "waitingForSignatures";
  threshold: number;
  validSignatures: number;
  remainingSignatures: number;
  signers: Address[];
};
export type Status = Approval | (Binding & { state: "unverified" | "invalid" }) | { state: "noPolicy" };
export interface PendingPolicy {
  policy: Policy;
  approval: (Approval | (Binding & { state: "unverified" })) & { signedBy: Address; storedAt: number; expiresAt: number };
}
export interface PolicyState {
  active: Policy | null;
  pending: PendingPolicy | null;
  agent: AgentReads | null;
}

const invalid = "Couldn’t verify the policy response. Refresh before signing.";
export function requireValid(value: unknown, message = invalid): asserts value {
  if (!value) throw new PolicyProblem(message);
}
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const digest = (h: unknown): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
const address = (a: unknown): a is Address => typeof a === "string" && isAddress(a);
function record(value: unknown): Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function parsePolicy(raw: unknown): Policy {
  const parsed = PolicySchema.safeParse(raw);
  requireValid(parsed.success && !policyShapeProblems(raw).length && canonicalJson(parsed.data) === canonicalJson(raw));
  return parsed.data;
}

function binding(obj: Record<string, unknown>): Binding {
  const { policyHash, version } = obj;
  requireValid(digest(policyHash) && integer(version) && typeof obj.message === "string" && obj.message.length > 0);
  return { policyHash, version };
}

export function parseApproval(value: unknown): Approval {
  const o = record(value);
  const { state, threshold, validSignatures, remainingSignatures, signers } = o;
  requireValid(integer(threshold) && integer(validSignatures) && Array.isArray(signers) && signers.every(address));
  requireValid(signers.length === validSignatures && new Set(signers).size === signers.length);
  requireValid(typeof remainingSignatures === "number" && remainingSignatures === Math.max(0, threshold - validSignatures));
  requireValid(state === "approved" ? remainingSignatures === 0 : state === "waitingForSignatures" && remainingSignatures > 0);
  return { ...binding(o), state: state === "approved" ? state : "waitingForSignatures",
    threshold, validSignatures, remainingSignatures, signers };
}

function parsePendingApproval(value: unknown): PendingPolicy["approval"] {
  const o = record(value);
  const { signedBy, storedAt, expiresAt } = o;
  requireValid(address(signedBy) && integer(storedAt) && integer(expiresAt) && expiresAt > storedAt && expiresAt <= 8.64e15);
  requireValid(o.state === "unverified" || o.state === "waitingForSignatures");
  const approval = o.state === "unverified" ? { ...binding(o), state: "unverified" as const } : parseApproval(o);
  return { ...approval, signedBy, storedAt, expiresAt };
}

export function parsePending(value: unknown): PendingPolicy {
  const o = record(value);
  const policy = parsePolicy(o.policy), approval = parsePendingApproval(o.approval);
  requireValid(policy.hash === approval.policyHash && policy.version === approval.version && policy.signedBy === approval.signedBy);
  return { policy, approval };
}

export function parseAgent(value: unknown, multisig: string): { reads: AgentReads; lastRunId: string | undefined } {
  const result = AgentViewSchema.safeParse(value);
  requireValid(result.success && result.data.multisig === multisig && address(result.data.key));
  const o = record(value);
  const reads: AgentReads = { key: result.data.key };
  if (o.policyApproval !== undefined) {
    const a = record(o.policyApproval);
    reads.approval = a.state === "noPolicy" ? { state: "noPolicy" }
      : a.state === "invalid" || a.state === "unverified" ? { ...binding(a), state: a.state } : parseApproval(a);
  }
  if (o.pendingPolicyApproval !== undefined) reads.pending = o.pendingPolicyApproval === null ? null : parsePendingApproval(o.pendingPolicyApproval);
  if (o.policySummary !== undefined) reads.summary = record(o.policySummary);
  return { reads, lastRunId: result.data.lastRunId };
}

export function voter(snapshot: SquadronSnapshot, key: string, agent?: string): boolean {
  return key !== agent && snapshot.members.some((m) => m.key === key && m.kind === "human" && m.vote);
}

export function checkCounts(a: Approval, policy: Policy, snapshot: SquadronSnapshot, agent?: string): void {
  requireValid(a.threshold === snapshot.threshold && a.policyHash === policy.hash && a.version === policy.version &&
    a.signers.includes(policy.signedBy) && a.signers.every((key) => voter(snapshot, key, agent)));
}

/** Verify the primary signatures. Extra signers are reported by the server, not returned with signature bytes. */
export async function verifyState(state: PolicyState, multisig: string, snapshot: SquadronSnapshot): Promise<void> {
  const { active, pending, agent } = state;
  requireValid(snapshot.multisig === multisig && integer(snapshot.threshold));
  for (const p of [active, pending?.policy]) {
    if (!p) continue;
    const check = await checkPolicy(p, { multisig, snapshot, ...(p === active ? {} : { previous: active }) });
    requireValid(check.ok && voter(snapshot, p.signedBy, agent?.key), "The policy signature, version or voting membership couldn’t be verified.");
  }
  if (pending && pending.approval.state !== "unverified") {
    checkCounts(pending.approval, pending.policy, snapshot, agent?.key);
  }
  const status = agent?.approval;
  if (status) {
    const target = active ?? pending?.policy;
    if (status.state === "noPolicy") requireValid(!target);
    else {
      requireValid(target && target.hash === status.policyHash && target.version === status.version);
      if ("signers" in status) {
        checkCounts(status, target, snapshot, agent?.key);
        if (!active) requireValid(status.state === "waitingForSignatures");
      }
    }
  }
  if (!active && pending && status && "signers" in status) {
    const a = pending.approval;
    requireValid("signers" in a && canonicalJson(status.signers) === canonicalJson(a.signers));
  }
  if (agent?.pending === null && pending) requireValid(pending.approval.state === "unverified");
  if (agent?.pending) {
    requireValid(pending && canonicalJson(pending.approval) === canonicalJson(agent.pending));
  }
  const s = agent?.summary;
  if (s) {
    requireValid(s.activeVersion === (active?.version ?? null) && s.activePolicyHash === (active?.hash ?? null) &&
      s.pendingVersion === (pending?.policy.version ?? null) && s.pendingPolicyHash === (pending?.policy.hash ?? null));
    const a = pending?.approval;
    if (a && "signers" in a) requireValid(s.pendingThreshold === a.threshold && s.pendingValidSignatures === a.validSignatures &&
      s.pendingRemainingSignatures === a.remainingSignatures);
  }
}

export async function readState(client: PolicyHost, multisig: string, snapshot: SquadronSnapshot, signal: AbortSignal): Promise<PolicyState> {
  const [active, pending, agent] = await Promise.all([
    client.read(multisig, signal), client.pending(multisig, signal), client.agentReads(multisig, signal),
  ]);
  const state = { active, pending, agent };
  await verifyState(state, multisig, snapshot);
  signal.throwIfAborted();
  return state;
}
