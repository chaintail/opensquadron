/**
 * Every word S12 puts on screen, from "On-screen words" in docs/design/screens/cut1/S12-members.md.
 *
 * Words marked BRIDGE are not in that list yet. Each is a change request to the S12 spec; the line
 * is the plainest true statement and moves with the spec when the word lands.
 */
export const W = {
  title: "Members",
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
  noAuthority: "Member vote",
  authorityReview: "This authority can replace members and change the threshold without a vote.",
  rentCollector: "Rent collector",
  vault: (index: number) => `Vault ${index}`,
  none: "None",
  spendingLimits: "Spending limits",
  per: { day: "every 24 hours", week: "every 7 days", month: "every 30 days", oneTime: "one-time cap" },
  readError: "Could not refresh members and permissions.",
  tryAgain: "Try again",
  // BRIDGE: a limit with no destination pays any address.
  anyAddress: "Any address",
  // BRIDGE: S05's wording for a failed refresh over values already read.
  showingFrom: (at: string) => `Showing values from ${at}.`,
} as const;
