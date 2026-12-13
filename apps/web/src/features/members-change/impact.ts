import type { ConfigAction, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { cancellationVotes, duration, unlockTime } from "../proposals/timing.ts";

export type Rule = Extract<ConfigAction, { op: "setTimeLock" | "changeThreshold" }>;

export function ruleOf(actions: readonly ConfigAction[]): Rule | undefined {
  return actions.find((a): a is Rule => a.op === "setTimeLock" || a.op === "changeThreshold");
}

export interface Wait {
  proposal: ProposalView;
  current: number;
  proposed: number;
  votes: number;
}

export interface Impact {
  coverage: "known" | "partial" | "unknown";
  waits: Wait[];
}

const unavailable: Impact = { coverage: "unknown", waits: [] };

function sameRules(read: SquadronSnapshot, current: SquadronSnapshot) {
  const roles = new Map(current.members.map((member) => [member.key, member]));
  return read.multisig === current.multisig && read.createKey === current.createKey &&
    read.timeLockSec === current.timeLockSec && read.threshold === current.threshold &&
    read.configAuthority === null && current.configAuthority === null &&
    Number.isSafeInteger(read.timeLockSec) && read.timeLockSec >= 0 && read.timeLockSec <= 7_776_000 &&
    roles.size === current.members.length && read.members.length === roles.size &&
    new Set(read.members.map((m) => m.key)).size === roles.size &&
    Number.isSafeInteger(read.threshold) && read.threshold > 0 && read.threshold <= read.members.filter(m => m.vote).length &&
    read.members.every((m) => {
      const other = roles.get(m.key);
      return !!other && m.initiate === other.initiate && m.vote === other.vote && m.execute === other.execute;
    });
}

function indexOf(text: string) {
  if (!/^(0|[1-9]\d{0,19})$/.test(text)) return;
  const index = BigInt(text);
  return index <= 0xffff_ffff_ffff_ffffn ? index : undefined;
}

/**
 * Read-only schedule, never execution eligibility. VaultTransactionExecute checks the original
 * approval timestamp against the multisig's lock at execution. ConfigTransactionExecute must
 * clear the existing lock before changing it. Both use the chain clock. See Squads v4
 * programs/squads_multisig_program/src/instructions/{vault,config}_transaction_execute.rs.
 */
export function impactOf(
  rule: Rule,
  current: SquadronSnapshot,
  read: SquadronSnapshot | undefined,
  proposals: readonly ProposalView[] | undefined,
  now: number,
): Impact {
  if (!read || !proposals || !sameRules(read, current) || !Number.isSafeInteger(now) || now <= 0) return unavailable;
  const total = indexOf(read.transactionIndex);
  const staleThrough = indexOf(read.staleTransactionIndex);
  if (total === undefined || staleThrough === undefined || staleThrough > total) return unavailable;
  if (rule.op === "changeThreshold" && (!Number.isSafeInteger(rule.newThreshold) ||
    rule.newThreshold < 1 || rule.newThreshold > read.members.filter((m) => m.vote).length)) return unavailable;
  const members = read.members.map((m) => m.key);
  const delay = rule.op === "setTimeLock" ? rule.newTimeLock : read.timeLockSec;
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 7_776_000) return unavailable;
  let partial = read.transactionIndex !== current.transactionIndex ||
    read.staleTransactionIndex !== current.staleTransactionIndex || BigInt(proposals.length) !== total;
  const seen = new Set<string>();
  const waits: Wait[] = [];
  for (const p of proposals) {
    const index = indexOf(p.index);
    if (index === undefined || index === 0n || index > total || p.multisig !== read.multisig ||
      !p.read.match || seen.has(p.index)) return unavailable;
    seen.add(p.index);
    if (p.status !== "approved" || p.kind !== "vault") continue;
    const at = unlockTime(p, read);
    const proposed = p.statusAt + delay * 1_000;
    if (at === undefined || p.statusAt <= 0 || p.statusAt > now ||
      p.read.endpoints.length !== 2 || !p.read.endpoints[0] || !p.read.endpoints[1] ||
      p.read.endpoints[0] === p.read.endpoints[1] ||
      (index <= staleThrough) !== p.stale || !Number.isSafeInteger(proposed) || proposed > 8_640_000_000_000_000 ||
      ![read.multisig, p.pdas.proposal, p.pdas.transaction].every(key => p.read.accounts.some(a =>
        a.address === key && Number.isSafeInteger(a.slot) && a.slot > 0 && /^[a-f0-9]{64}$/.test(a.dataHash)))) {
      partial = true;
      continue;
    }
    waits.push({ proposal: p, current: at, proposed, votes: cancellationVotes(p.cancelled, members).length });
  }
  waits.sort((a, b) => a.current - b.current);
  return { coverage: partial ? "partial" : "known", waits };
}

/** Summarize only the checked rule and pre-change settings on the hold sheet. */
export function ruleSummary(rule: Rule, snapshot: SquadronSnapshot): string {
  const oldWait = snapshot.timeLockSec ? ` and the current wait of ${duration(snapshot.timeLockSec)}` : "";
  const votes = snapshot.threshold === 1 ? "1 approval" : `${snapshot.threshold} approvals`;
  const prefix = `This change needs ${votes}${oldWait} before a member with Execute can apply it. `;
  if (rule.op === "changeThreshold") {
    const cancel = rule.newThreshold === 1 ? "1 vote" : `${rule.newThreshold} votes`;
    return prefix + `Vault proposals stay approved. Cancellation will need ${cancel} and is never automatic.`;
  }
  return prefix + (rule.newTimeLock < snapshot.timeLockSec
    ? "Approved vault proposals could run immediately when the shorter wait takes effect."
    : "A longer wait can delay an approved vault proposal again. It could still run first under the current rule.");
}
