/**
 * Every word of the S12 change flow. The S12 spec names "Propose change" and the permission, setting
 * and limit words (reused from ../members/words.ts); it lists no word for the change flow itself.
 * The words below are those missing words, in one block, so the spec can adopt them in one edit.
 * Each line is the plainest true statement. They are a change request to
 * docs/design/screens/cut1/S12-members.md.
 */
export const C = {
  title: "Propose change",
  back: "Back",
  now: "Now",
  kindLabel: "What to change",
  kinds: { add: "Add member", remove: "Remove member", threshold: "Threshold", timelock: "Time lock", rent: "Rent collector" },

  // add
  newKey: "New key",
  keyHint: "Paste the member's Solana address",
  permissions: "Permissions",
  badAddress: "That is not a Solana address.",
  alreadyMember: "That key is already a member.",
  noPermission: "Pick at least one permission.",
  noVoteNeeded: "This key will not vote.",

  // remove
  removeWho: "Remove who",
  tooFewVoters: (threshold: number, left: number) => `Threshold ${threshold} needs ${threshold} voters. ${left} would stay. Lower the threshold first.`,
  lastMember: "A squadron needs at least one member.",
  keepRoles: "The squadron must keep one member who can propose, one who can vote and one who can execute.",

  // threshold
  newThreshold: "New threshold",
  sameThreshold: "That is the threshold now.",
  less: "Fewer approvals",
  more: "More approvals",
  ofVoters: (n: number, v: number) => `${n} of ${v}`,

  // time lock
  newTimeLock: "New time lock",
  seconds: "Seconds",
  sameTimeLock: "That is the time lock now.",
  noWait: "With no wait, an approved proposal can execute immediately.",
  badSeconds: "Enter 0 to 7,776,000 whole seconds (90 days).",

  // rent collector
  newRent: "New rent collector",
  vault0: "Vault 0",
  none: "None",
  otherKey: "Other key",
  sameRent: "That is the rent collector now.",

  // before and after
  beforeAfter: "Before and after",
  before: "Before",
  after: "After",
  nothingYet: "Fill in the change to see it here.",

  // checks
  checksTitle: "Before you remove",
  limitsTitle: "Spending limits naming this key",
  limitsNote: "Removed in the same proposal.",
  limitsNone: "No spending limit names this key.",
  anyAddress: "Any address",
  approvedTitle: "Approved proposals that stay",
  approvedNote: "They stay approved. Removing a key cancels nothing.",
  approvedNone: "No approved proposal is waiting.",
  approvedByKey: "Approved by this key",
  stale: (open: number) => `This change makes earlier proposals stale. ${open} ${open === 1 ? "is" : "are"} open now. Approved vault and batch transactions can still execute.`,

  // create
  create: "Create proposal",
  createApprove: "Create and approve",
  holdCreate: "Hold to create",
  holdCreateApprove: "Hold to create and approve",
  keepHolding: "Keep holding",
  openingWallet: "Opening wallet",
  created: (index: string) => `Proposal #${index} created`,
  preparing: "Preparing",
  sending: "Sending",
  notSent: "Not sent",
  tryAgain: "Try again",
  confirmInWallet: (wallet: string) => `Confirm in ${wallet}`,
  signsWith: (wallet: string, key: string) => `Signs with ${wallet}, key ${key}`,
  walletClosed: "The wallet closed before signing.",
  walletChanged: "The wallet changed the transaction. Nothing was sent.",
  summary: "Changes",

  // stops and states
  watchOnly: "Watching only. Connect a wallet that can propose.",
  walletNeeded: "Connect a wallet to create a proposal.",
  cannotPropose: "This key cannot propose in this squadron.",
  needPair: "Signing needs two RPC endpoints. Add the second in Settings.",
  endpointsDisagree: "Endpoints disagree. Nothing to sign.",
  authoritySet: "The config authority controls changes. Member proposals are unavailable.",
  loadFailed: "Could not verify the account and its limits.",
  changedSinceShown: "The squadron changed since it was shown. Read it again.",
  readAgain: "Read again",
  tryAgainRead: "Try again",
  agentFlag: "This key can only propose. It is asking for a change to who holds power.",
} as const;
