import type { ProposalView, SquadronSnapshot } from "@opensquadron/contracts";

type ProposalClock = Pick<ProposalView, "kind" | "status" | "stale" | "statusAt" | "executableAt" | "threshold" | "read">;

/**
 * The account read already includes the current squadron's time lock. If that read
 * and the separately loaded squadron disagree, don't invent a new unlock date.
 * The chain clock, verified again when signing, decides actual eligibility.
 */
export function unlockTime(p: ProposalClock, snapshot: SquadronSnapshot): number | undefined {
  const at = p.executableAt;
  if (!p.read.match || p.status !== "approved" || (p.stale && p.kind === "config") ||
    p.threshold !== snapshot.threshold ||
    !Number.isSafeInteger(p.statusAt) || p.statusAt < 0 ||
    !Number.isSafeInteger(snapshot.timeLockSec) || snapshot.timeLockSec < 0 ||
    at === undefined || !Number.isSafeInteger(at) || at > 8_640_000_000_000_000 ||
    at !== p.statusAt + snapshot.timeLockSec * 1000) return;
  return at;
}

/** Squads proposal_vote retains previous cancel votes from members, including
 * members whose Vote permission changed. A new vote requires Vote today. */
export function cancellationVotes(cancelled: readonly string[], members: readonly string[]): string[] {
  const current = new Set(members);
  return [...new Set(cancelled)].filter(key => current.has(key));
}

export function duration(seconds: number): string {
  const units = [[86_400, "d"], [3_600, "h"], [60, "min"], [1, "s"]] as const;
  const parts = [];
  for (const [size, unit] of units) {
    const count = Math.floor(seconds / size);
    if (count > 0) parts.push(`${count} ${unit}`);
    seconds %= size;
  }
  return parts.join(" ") || "0 s";
}

const localTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", year: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});

export function unlockDate(time: number): string {
  return localTime.format(time);
}
