/**
 * Every word S13 puts on screen, from "On-screen words" in docs/design/screens/cut1/S13-health.md.
 *
 * Words marked BRIDGE are not in that list yet. Each is a change request to the S13 spec; the line
 * is the plainest true statement and moves with the spec when the word lands.
 */
export const W = {
  title: "Health",
  readAt: (slot: number) => `Read from chain at slot ${slot.toLocaleString("en-US")}.`,
  names: {
    H1: "Time lock",
    H2: "Threshold",
    H3: "Controlled multisig",
    H4: "Spending limits",
    H5: "Approved, not executed",
    H6: "Durable nonce",
    H7: "Rent collector",
  },
  pass: "Pass",
  look: "Review",
  stop: "Stop",
  summaryPass: (n: number) => `${n} of ${n} checks pass`,
  summaryLook: (n: number) => (n === 1 ? "1 check needs review" : `${n} checks need review`),
  summaryStop: (n: number) => (n === 1 ? "1 check fails" : `${n} checks fail`),
  lingering: "Approved, not executed",
  cancel: "Cancel",
  readError: "Could not refresh health checks.",
  tryAgain: "Try again",

  // Evidence lines, pass then fail, from the table in the S13 spec.
  h1Pass: (lock: string) => `${lock} between approval and execution.`,
  h1Fail: "Approved proposals can execute immediately.",
  h2Pass: (t: number, n: number) => `${t} of ${n} must approve.`,
  h2Alone: (t: number, n: number) => `${t} of ${n} allows one key to approve and execute.`,
  h3Pass: "No config authority. Changes need a vote.",
  h3Fail: "One key can change members alone.",
  h4Pass: "No spending limits.",
  h4One: (amount: string, per: string) => `A key can spend up to ${amount} ${per} without a vote.`,
  h5Pass: "No overdue or stale approvals can execute.",
  h5Fail: (n: number) => (n === 1 ? "1 approved proposal can still be executed." : `${n} approved proposals can still be executed.`),
  h6Pass: "No durable nonce use found.",
  h6Fail: "A durable nonce can keep a signed transaction valid until the nonce changes.",
  h7Pass: (where: string) => `Rent returns to ${where}.`,
  h7Fail: "Rent stays locked until a collector is set.",

  // BRIDGE: the S13 table has no line for these cases.
  h4Many: (n: number) => `${n} limits let keys spend without a vote.`,
  notRun: "This check did not run.",
  notRunParts: (parts: string[]) => `The scan did not cover ${parts.join(" or ")}.`,
  per: { day: "every 24 hours", week: "every 7 days", month: "every 30 days", oneTime: "in total" },
  // BRIDGE: S05's wording for a failed refresh over values already read.
  showingFrom: (at: string) => `Showing values from ${at}.`,
} as const;
