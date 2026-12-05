/**
 * Every word S12 puts on screen, from "On-screen words" in docs/design/screens/cut1/S12-members.md.
 *
 * Words marked BRIDGE are not in that list yet. Each is a change request to the S12 spec; the line
 * is the plainest true statement and moves with the spec when the word lands.
 */
export const W = {
  title: "Members",
  squadron: "Squadron",
  afterApproval: (wait: string) => `${wait} wait after approval`,
  readAt: (slot: number) => `Read from chain at slot ${slot.toLocaleString("en-US")}.`,
  propose: "Propose",
  vote: "Vote",
  execute: "Execute",
  agent: "Agent",
  you: "You",
  unlabelled: "Unlabelled",
  copy: "Copy",
  explorer: "Explorer",
  agentLine: "Can propose. Cannot approve or execute.",
  settings: "Settings",
  onChain: "On-chain",
  threshold: "Threshold",
  timeLock: "Time lock",
  configAuthority: "Config authority",
  noAuthority: "None, changes need a vote",
  authorityReview: "One key can change the members alone",
  rentCollector: "Rent collector",
  vault: (index: number) => `Vault ${index}`,
  none: "None",
  spendingLimits: "Spending limits",
  per: { day: "per day", week: "per week", month: "per month", oneTime: "once" },
  readError: "Could not read members from either endpoint.",
  tryAgain: "Try again",
  // BRIDGE: a limit with no destination pays any address.
  anyAddress: "Any address",
  // BRIDGE: S05's wording for a failed refresh over values already read.
  showingFrom: (at: string) => `Showing values from ${at}.`,
} as const;
