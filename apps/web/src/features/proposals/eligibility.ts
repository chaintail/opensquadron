/** Shared by navigation, the proposal inbox and the overview. This module
 * needs only the current snapshot and the proposal being displayed. */
import type { Member, ProposalView, SquadronSnapshot, UnixMs } from "@opensquadron/contracts";
import { unlockTime } from "./timing.ts";

// ---- who is reading ----

/** The key the screen acts for: a connected wallet can sign; a watched key only reads. */
export interface Viewer {
  key: string | null;
  canSign: boolean;
}

export function voters(snapshot: SquadronSnapshot): Member[] {
  return snapshot.members.filter((m) => m.vote);
}

export function memberOf(snapshot: SquadronSnapshot, key: string | null): Member | undefined {
  return key === null ? undefined : snapshot.members.find((m) => m.key === key);
}

/** Watch-only and no identity read the same: no "you" edges, no Needs you tab. */
export function isWatchOnly(viewer: Viewer): boolean {
  return !viewer.canSign || viewer.key === null;
}

// ---- proposal facts ----

export function isOpen(p: ProposalView): boolean {
  return p.status === "active" || p.status === "approved";
}

export function isFinished(p: ProposalView): boolean {
  return p.status === "executed" || p.status === "rejected" || p.status === "cancelled";
}

export function hasVoted(p: ProposalView, key: string): boolean {
  return p.approved.includes(key) || p.rejected.includes(key);
}

export function executionBlock(p: ProposalView, snapshot: SquadronSnapshot): string | undefined {
  if (!p.read.match) return "Endpoints disagree";
  if (p.kind === "batch") return "Batch execution unavailable here";
  if (p.stale && p.kind === "config") return "Stale settings change";
  if (hasUnknownInstruction(p)) return "Unknown instruction";
  if (unlockTime(p, snapshot) === undefined) return "Unlock time unverified";
  const check = p.executeCheck;
  if (chainLocked(p)) return;
  if (check && (check.scope !== "execute" || check.verdict !== "confirmed")) return "Execute check failed";
  return;
}

export function chainLocked(p: ProposalView): boolean {
  return p.executeCheck?.scope === "execute" && p.executeCheck.verdict === "unconfirmed" && p.executeCheck.reason === "locked";
}

export function unlocked(p: ProposalView, now: UnixMs): boolean {
  return p.read.match && p.status === "approved" && !(p.kind === "config" && p.stale)
    && Number.isSafeInteger(now) && now >= 0 && p.executableAt !== undefined
    && Number.isSafeInteger(p.executableAt) && p.executableAt >= p.statusAt && p.executableAt <= now;
}

/** True when the proposal holds any undecoded instruction or an unknown-program flag. */
export function hasUnknownInstruction(p: Pick<ProposalView, "actions" | "flags">): boolean {
  return p.actions.length === 0 || p.actions.some((a) => a.kind === "unknown") || p.flags.some((f) => f.code === "UNKNOWN_PROGRAM");
}

/** Your key can vote and has not, or the proposal is unlocked and your key can execute. */
export function needsYou(p: ProposalView, snapshot: SquadronSnapshot, viewer: Viewer, now: UnixMs): boolean {
  if (isWatchOnly(viewer) || !p.read.match || p.kind === "batch") return false;
  const me = memberOf(snapshot, viewer.key);
  if (!me) return false;
  if (p.status === "active") return !p.stale && me.vote && !hasVoted(p, me.key);
  if (p.status === "approved") return me.execute && unlocked(p, now) && !chainLocked(p) && !executionBlock(p, snapshot);
  return false;
}
