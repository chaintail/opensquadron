import type { BriefingChange, BriefingLink, Member, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import type { AgentDuty, AgentRunRecord, AgentView } from "@opensquadron/contracts/agentic";
import { age, percent, rawToExact, shortKey } from "@opensquadron/ui-web";
import { buildActions, emptyDraft, limitsNaming, withCleanup } from "../members-change/model.ts";
import { RUN_ID } from "./client.ts";
import type { Agent } from "./client.ts";

export const DUTIES: Record<AgentDuty, { title: string; help: string }> = {
  watch: { title: "Watch the policy", help: "Check the treasury against its rules and suggest actions." },
  audit: { title: "Check new proposals", help: "Explain proposed changes for human review." },
  briefing: { title: "Write a briefing", help: "Summarize balances, changes and items awaiting a decision." },
};

export function memberOf(snapshot: SquadronSnapshot | undefined, key?: string): Member | undefined {
  const entries = snapshot?.members.filter(m => m.key === key);
  return entries?.length === 1 ? entries[0] : undefined;
}

export function permission(snapshot: SquadronSnapshot | undefined, agent: AgentView) {
  const member = memberOf(snapshot, agent.key);
  const present = snapshot?.multisig === agent.multisig;
  const limits = present ? limitsNaming(snapshot, agent.key).length : 0;
  const elevated = !!(member?.vote || member?.execute || limits || snapshot?.configAuthority === agent.key);
  const ok = present && !!member?.initiate && !elevated;
  return { member: present ? member : undefined, ok, limits, elevated: present && elevated };
}

export function blocker(snapshot: SquadronSnapshot | undefined, agent: Agent): string | null {
  if (!snapshot || snapshot.multisig !== agent.multisig) return "Verify the current squadron permissions before running the agent.";
  const read = permission(snapshot, agent);
  if (read.elevated) return "This key has more access than Propose. Pause the agent and review its permissions.";
  if (!read.ok) return "The agent needs Propose permission before it can run.";
  if (agent.state === "notMember") return "The service hasn’t confirmed membership. Refresh to check again.";
  if (agent.approval?.state !== "approved") return "Review the active policy and its signatures before running the agent.";
  if (agent.approval.threshold !== snapshot.threshold || agent.approval.signers.some(key => {
    const voter = memberOf(snapshot, key);
    return !voter?.vote || voter.kind !== "human" || key === agent.key;
  })) return "The policy signatures don’t match the current voters. Review the policy.";
  return null;
}

/** Always reconstruct a change from the verified roster and exactly one key.
 * The server cannot supply an instruction, fee payer, threshold or signer. */
export function membershipChange(op: "add" | "remove", key: string, snapshot: SquadronSnapshot) {
  if (snapshot.configAuthority || key === snapshot.multisig || snapshot.vaults.some(v => v.address === key)) return null;
  if (op === "add" && limitsNaming(snapshot, key).length) return null;
  const built = buildActions(op === "add"
    ? { ...emptyDraft("add"), addKey: key, addPropose: true, addVote: false, addExecute: false }
    : { ...emptyDraft("remove"), removeKey: key }, snapshot);
  if (!built.ok) return null;
  return { entered: built.actions, shown: withCleanup(built.actions, snapshot), alsoApprove: false as const };
}

export function linkedChange(rows: readonly ProposalView[], key: string, multisig: string, op: "add" | "remove") {
  return rows.find(p => p.multisig === multisig && p.kind === "config" && !p.stale &&
    (p.status === "active" || p.status === "approved" || p.status === "draft") &&
    p.actions.some(action => action.kind === "config" && action.op === (op === "add" ? "addMember" : "removeMember") &&
      (op === "add" ? action.after : action.before).split(/[\s;,]+/u).includes(key)));
}

const names: Record<string, string> = {
  schedule: "Scheduled check", "watcher.balance": "Balance change", "watcher.position": "Position change",
  "watcher.proposal": "New proposal", runNow: "Member request",
};
export function trigger(value: string) {
  const key = value.split(":")[0]!;
  return Object.hasOwn(names, key) ? names[key]! : "Agent check";
}
export function outcome(status: AgentRunRecord["status"] | "checked", proposed?: string): string {
  if (status === "proposed") return proposed ? "Proposal #" + proposed : "Proposal reported";
  if (status === "advised") return "Advice";
  if (status === "checked") return "Checked";
  if (status === "refused-by-guard") return "Blocked by a safeguard";
  return "Run failed";
}
export function words(input: string) {
  const clean = input.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ");
  return clean.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[:_]/g, " ").replace(/^./, first => first.toUpperCase());
}
export const when = (at: number): string => new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
}).format(at);
export const elapsed = (at: number, now: number) => at > now ? "Time unverified" : age(now - at);
export const rent = (lamports: string) => rawToExact(lamports, 9) + " SOL";
export const balanceLevel = (raw: string) => BigInt(raw) < 4_000_000n ? "low" : BigInt(raw) < 10_000_000n ? "watch" : "ok";
export function runPath(base: string, id: string) {
  return base + "/agents/runs/" + encodeURIComponent(id);
}

export function briefingPath(base: string, link: BriefingLink) {
  switch (link.to) {
    case "asset": return base + "/assets?mint=" + encodeURIComponent(link.mint);
    case "vault": return base + "/assets?vault=" + link.vaultIndex;
    case "position": return base + "/positions?account=" + encodeURIComponent(link.account);
    case "policy": return base + "/policy";
    case "proposal": return base + "/proposals/" + link.transactionIndex;
    case "run": return RUN_ID.test(link.runId) ? runPath(base, link.runId) : base + "/agents";
  }
}

export function changed(row: BriefingChange): [string, string] {
  switch (row.kind) {
    case "price": return [row.asset.symbol || shortKey(row.asset.mint), percent(row.changePct, 2, "halfEven", "always")];
    case "balance": return ["Vault " + row.vaultIndex, row.amount + " " + (row.asset.symbol || shortKey(row.asset.mint))];
    case "position": return [row.symbol + " " + row.side, words(row.event)];
    case "proposal": return ["Proposal #" + row.transactionIndex, words(row.status)];
  }
}
