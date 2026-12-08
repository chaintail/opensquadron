/**
 * Every word S09 and S10 put on screen, from the "On-screen words" sections of
 * docs/design/screens/cut1/S09-proposals.md and S10-proposal-detail.md.
 *
 * Decoded action titles and lines come only from the wording table in @opensquadron/decode.
 * FLAG_TITLES bridges the decode flag table the S10 spec names; it moves to @opensquadron/decode
 * when that table lands (change request to the decode owners).
 */
import type { RiskCode } from "@opensquadron/contracts";

export const W = {
  proposals: "Proposals",
  needs: "Needs you",
  active: "Active",
  history: "History",
  allVaults: "All vaults",
  allKinds: "All kinds",
  today: "Today",
  now: "now",
  vault: (i: number) => `Vault ${i}`,
  threshold: (threshold: number, voters: number) => `${threshold} of ${voters} signers approve before anything moves.`,

  emptyNeedsTitle: "Nothing needs you",
  emptyNeedsLine: "Proposals that need your vote show here.",
  emptyNeedsAction: "Active proposals",
  emptyActiveTitle: "No open proposals",
  emptyActiveLine: "Create one from Send or the hedge planner.",
  emptyActiveAction: "Send",
  emptyActiveHistory: (n: number) => `${n} finished ${n === 1 ? "proposal is" : "proposals are"} in History.`,
  emptyHistoryTitle: "No finished proposals yet",
  readError: "Could not read proposals from either endpoint.",
  tryAgain: "Try again",

  executed: "Executed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  voting: "Voting",
  approved: "Approved",
  stale: "Stale",

  proposedBy: "Proposed by",
  you: "you",
  permPropose: "Propose",
  permVote: "Vote",
  permExecute: "Execute",

  verdictKeeperLine: "The request was simulated as the vault.",
  verdictKeeperFill: "A Jupiter keeper fills it after execute.",
  verdictNone: "No simulation result for this proposal.",
  decidedLine: "Checks and live estimates are for open proposals, so they are not shown here.",
  verdictContradicted: "The simulation does not match what this proposal says it does.",
  simulatedAsVault: "Simulated as vault",
  requestSimulated: "Request simulated",
  notSimulated: "Not simulated",
  contradicted: "Contradicted",
  fillByKeeper: "Fill by keeper",
  agent: "Agent",
  experimental: "Experimental",

  onChain: "On-chain",
  policy: "Policy",

  secChanges: "What changes",
  secInstructions: "Instructions",
  secApprovals: "Approvals",
  secReadFrom: "Read from",
  decoded: "Decoded",
  raw: "Raw",
  heldUntilFill: "held until the fill",
  position: (venue: string) => `${venue} position`,

  program: "Program",
  accounts: "Accounts",
  data: "Data",
  signer: "signer",
  writable: "writable",
  checkingExecute: "Checking the execute on both endpoints",
  tableEntry: (table: string, entry: number) => `Lookup table ${table}, entry ${entry}`,

  waitingOnYou: "Waiting on you",
  notYet: "Not yet",
  timeLock: (wait: string, ordinal: string) => `${wait} wait after the ${ordinal} approval`,

  accountsMatch: "Accounts match",
  accountsDiffer: "Accounts differ",
  slot: (slot: string) => `slot ${slot}`,
  proposalOnExplorer: "Proposal on explorer",
  transactionOnExplorer: "Transaction on explorer",

  approve: "Approve",
  reject: "Reject",
  approveAnyway: "Approve anyway",
  ack: "I read the warning above",
  execute: "Execute",
  cancel: "Cancel",
  approveAndExecute: "Approve and execute",
  proposeAgain: "Propose again",
  youApproved: (more: number) => `You approved. Waiting on ${more} more.`,
  unknownInstruction: "Unknown instruction. Cannot approve or execute.",
  /** The unknown action's advice line on a proposal the unknown-instruction block stops. */
  unknownBlockedLine: "Cannot approve or execute.",
  rejectedNothingMoved: "Rejected. Nothing moved.",
  connectToVote: "Connect a wallet to vote",
  connect: "Connect",
  signsWith: (wallet: string, key: string) => `Signs with ${wallet}, key ${key}`,
  back: "Back to proposals",
} as const;

export type KindWord = "Send" | "Swap" | "Hedge" | "Close" | "Settings change" | "Unknown";

/** Venue names as the venue panel and What changes write them. */
export const VENUE_WORDS = { jupiter: "Jupiter Perps", percolator: "Percolator", phoenix: "Phoenix" } as const;

export const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"] as const;

/** One short title per risk flag code. */
export const FLAG_TITLES: Record<RiskCode, string> = {
  VAULT_TAKEOVER: "Vault ownership changes",
  AUTHORITY_CHANGE: "Account authority changes",
  TOKEN_DELEGATE_OR_CLOSE: "Token delegate or close",
  AGENT_CONFIG_PROPOSAL: "Agent proposes a settings change",
  ORPHANED_SPENDING_LIMIT: "Spending limit left without members",
  PRICE_TOLERANCE_EXCEEDED: "Price outside tolerance",
  PROVIDER_SPREAD_HIGH: "Price sources disagree",
  DATA_STALE: "Price data is old",
  UNKNOWN_PROGRAM: "Unknown program",
  NEW_RECIPIENT: "New recipient",
  DUPLICATE_PAYMENT: "Same payment as before",
  TREASURY_SHARE_HIGH: "Large share of the treasury",
  SIMULATION_FAILED: "Simulation failed",
  SIMULATION_CONTRADICTED: "Simulation contradicts the proposal",
  ENDPOINT_MISMATCH: "Endpoints disagree",
  STALES_PENDING_PROPOSALS: "Makes open proposals stale",
  POLICY_BREACH: "Breaks a policy rule",
  TOKEN_SECURITY: "Token security warning",
  PRICE_BAND_PASSED: "Price limit passed",
  NONCE_USE: "Uses a durable nonce",
  HEALTH: "Squadron health",
};
