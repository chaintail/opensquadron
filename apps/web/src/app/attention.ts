import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import { executionBlock, memberOf, needsYou } from "../features/proposals/eligibility.ts";
import { unlockTime } from "../features/proposals/timing.ts";

/** The badge and the Needs you tab must agree. A future unlock is a reason
 * to refresh the read, never a substitute for a successful execution check. */
export function proposalAttention(
  squad: SquadronSnapshot | undefined,
  proposals: readonly ProposalView[] | undefined,
  signer: string | null,
  now: number,
): { count: number; nextUnlock: number | null } {
  let count = 0;
  let nextUnlock: number | null = null;
  if (!squad || !proposals || !signer) return { count, nextUnlock };
  const member = memberOf(squad, signer);
  if (!member) return { count, nextUnlock };
  const viewer = { key: signer, canSign: true };
  for (const p of proposals) {
    if (p.multisig !== squad.multisig) continue;
    if (needsYou(p, squad, viewer, now)) {
      count++;
      continue;
    }
    if (!member.execute || p.status !== "approved") continue;
    const at = unlockTime(p, squad);
    if (at !== undefined && at > now && (nextUnlock === null || at < nextUnlock) && !executionBlock(p, squad)) nextUnlock = at;
  }
  return { count, nextUnlock };
}

interface DecisionRead {
  data: readonly ProposalView[] | undefined;
  fetchStatus: "idle" | "fetching" | "paused";
  isError: boolean;
  error: unknown;
  errorUpdateCount: number;
  failureCount: number;
  failureReason: unknown;
}

export type PersonalQueue =
  | { state: "checking" | "paused" | "retrying" | "unavailable"; error: unknown }
  | { state: "known"; count: number; nextUnlock: number | null; refreshing: boolean };

/** The strict query can retain rows after a failed refresh. Use them only while a
 * healthy read is in flight, never during backoff or following a denial. */
export function personalQueue(
  squad: SquadronSnapshot | undefined,
  signer: string | null,
  read: DecisionRead,
  now: number,
): PersonalQueue | null {
  if (!squad || !signer) return null;
  const member = memberOf(squad, signer);
  if (!member?.vote && !member?.execute) return null;
  if (read.fetchStatus === "paused") return { state: "paused", error: null };
  const refreshing = read.fetchStatus === "fetching";
  if (read.isError || read.failureCount > 0 || (!read.data && read.errorUpdateCount > 0)) {
    return { state: refreshing ? "retrying" : "unavailable", error: read.failureReason ?? read.error };
  }
  if (!read.data) return { state: "checking", error: null };
  return { state: "known", refreshing, ...proposalAttention(squad, read.data, signer, now) };
}
