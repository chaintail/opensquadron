/** Only the live quick read can be windowed. A full count has no scope marker. */
export function recentPendingSummary(value: { pendingCount: number }): string | undefined {
  if (!("pendingScope" in value && value.pendingScope === "recent")) return undefined;
  return value.pendingCount > 0
    ? `${value.pendingCount} pending in the last 50 transactions`
    : "None pending in the last 50 transactions";
}
