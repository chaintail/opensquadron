/**
 * Every word on S23, from docs/design/screens/cut23/S23-policy.md ("On-screen words").
 * The lines marked "not in the spec" are change requests to that file's word list; they are kept
 * here, in one place, so the file can take them without touching the screen.
 */

/** Attribution: the two cells of the spec's table; `words.test.ts` compares them with the G-CG1 file. */
export const ATTRIBUTION = {
  text: "Powered by Coingecko API",
  url: "https://www.coingecko.com/en/api/",
} as const;

export const W = {
  title: "Policy",
  loading: "Loading policy rules…",
  offline: "Offline. Reconnect to check the policy.",
  loadingPrices: "Loading prices…",
  holdingsUnavailable: "Couldn’t refresh the assets used for pricing.",
  edit: "Edit policy",
  export: "Export JSON",
  cancel: "Cancel",
  sign: "Sign policy",
  create: "Create policy",
  signed: (version: number) => `Policy v${version} signed`,

  allHold: "All rules hold",
  breaches: (n: number) => `${n} ${n === 1 ? "breach" : "breaches"}`,
  checked: (at: string) => `Checked ${at}`,
  breach: "Breach",

  groupPolicy: "Policy",
  groupOnChain: "On-chain",
  pricesUsed: "Prices used",
  pool: (usd: string) => `Pool ${usd}`,
  markValue: "Mark value",
  liquidityValue: "Liquidity value",

  rule: {
    monthlySpend: "Monthly spend",
    runway: "Runway",
    singleAsset: "Single asset",
    executionDiscount: "Price tolerance",
    providerSpread: "Price sources apart",
    poolImpact: "Pool impact",
    hedgeBand: "Hedge band",
    leverage: "Leverage",
    agentMayPropose: "Agent may propose",
    agentDailyProposals: "Proposals per day",
    threshold: "Threshold",
    timeLock: "Time lock",
    agentPermission: "Agent permission",
    spendingLimit: "Spending limits",
  },
  yes: "Yes",
  no: "No",
  none: "None",
  min: (v: string) => `min ${v}`,
  max: (v: string) => `max ${v}`,
  band: (min: number, max: number) => `${min}% to ${max}%`,
  hedged: (symbol: string, pct: string) => `${symbol} ${pct} hedged`,
  months: (v: string) => `${v} months`,
  ofCount: (a: number, b: number) => `${a} of ${b}`,
  seconds: (v: string) => `${v} s`,
  proposeOnly: "Propose only",
  canVote: "Can vote",
  canExecute: "Can execute",

  version: (v: number) => `Version ${v}`,
  versionShort: (v: number) => `v${v}`,
  hash: "Hash",
  signedBy: "Signed by",
  agentReads: (v: number) => `Last agent run used v${v}`,
  agentReadsOlder: "The last agent run used a different policy", // not in the spec: the run record carries a hash, not a version
  copy: "Copy",

  emptyTitle: "No policy",
  emptyBody: "Set the rules the agent follows.",
  notOffered: "This server doesn’t offer the hosted agent for this squadron.",
  unavailable: "The policy service is unavailable on this server.",
  readError: "Could not read the policy.",
  retry: "Try again",
  numberFrom: (min: number, max: number) => `Enter a number from ${min} to ${max}.`,
  numberFromOnly: (min: number) => `Enter a number from ${min}.`, // not in the spec: fields without an upper bound
  minAboveMax: "Min is above max.",

  watchOnly: "Connect a wallet to edit", // not in the spec
  membersOnly: "Only voting members can sign a policy.", // not in the spec
  connect: "Connect", // S05's watch-only action
  noMessageSigning: "This wallet cannot sign a message.", // not in the spec
  notSent: "Not sent", // S11's failure line (cut1 README, "Optimistic vote")
  signsWith: (wallet: string, key: string) => `Signs with ${wallet} ${key}`,

  units: { usd: "USD", months: "months", pct: "%", x: "x", perDay: "a day" },
} as const;
