import type { SquadronSnapshot } from "@opensquadron/contracts";
import { AGENT, CONTROLLER, DIRECTOR, NEW_KEY, TREASURER } from "../../members-change/tests/constants.ts";
import { SECOND as SECOND_LIMIT, THIRD as LAST_LIMIT } from "../../create/e2e/constants.ts";

export const SECOND = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";

/** Two identical caps on the same vault. Only the address distinguishes the removal target. */
export function accessSnapshot(snapshot: SquadronSnapshot, controller = CONTROLLER): SquadronSnapshot {
  const shared = { ...snapshot.spendingLimits[0]!, amount: "1500000000", mint: "SOL", remaining: "0", period: "week" as const };
  return {
    ...snapshot,
    members: snapshot.members.map(m => m.key === TREASURER ? { ...m, label: "Travel desk" } : m),
    spendingLimits: [
      { ...shared, members: [TREASURER, DIRECTOR], destinations: [controller] },
      { ...shared, address: SECOND_LIMIT, members: [NEW_KEY, DIRECTOR], destinations: [] },
      { ...shared, address: "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj", period: "oneTime",
        members: [TREASURER], destinations: [DIRECTOR, TREASURER] },
      { ...shared, address: LAST_LIMIT, members: [AGENT], destinations: [TREASURER] },
    ],
  };
}
