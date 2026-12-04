import type { Address, RiskFlag, SquadronSnapshot } from "@opensquadron/contracts";

/** A key that may only create proposals: Initiate without Vote and without Execute. */
export function isInitiateOnly(member: { initiate: boolean; vote: boolean; execute: boolean }): boolean {
  return member.initiate && !member.vote && !member.execute;
}

/**
 * `AGENT_CONFIG_PROPOSAL` is raised for a config proposal whose creator is an Initiate-only member.
 * The creator is read from the proposal's own account, never taken from a label.
 */
export function configProposalFlags(creator: Address, snapshot: Pick<SquadronSnapshot, "members">): RiskFlag[] {
  const member = snapshot.members.find(candidate => candidate.key === creator);
  if (!member || !isInitiateOnly(member)) return [];
  return [{
    code: "AGENT_CONFIG_PROPOSAL",
    severity: "danger",
    enforcement: "advisory",
    evidence: { creator, permissions: "Initiate only", memberKind: member.kind, ...(member.label ? { label: member.label } : {}) },
  }];
}
