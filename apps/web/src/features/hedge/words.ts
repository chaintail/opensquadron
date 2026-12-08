/**
 * Every string S20 shows, from docs/design/screens/cut1/S20-hedge-planner.md ("On-screen words").
 * Strings marked "CR" are not in the spec's list yet; they cover states the spec names without words
 * (watch-only, empty, stale, the local sign step) and are listed as a change request to that file.
 */
export const W = {
  title: "Hedge planner",
  lede: "Short a perp to offset SOL the vaults hold.",
  // sections
  secRatio: "Hedge ratio",
  secMove: "If SOL moves",
  secVenues: "Venues",
  secResult: "Result",
  secScenarios: "Scenarios",
  hedgedOverUnhedged: "Hedged over unhedged",
  // exposure head
  solHeld: "SOL held",
  edit: "Edit",
  whatIf: "What-if",
  reset: "Reset",
  // ratio
  dragToSet: "Drag to set the ratio",
  ratioLabel: "Hedge ratio, percent of SOL held",
  short: "short",
  // price move
  priceMove: "SOL price move",
  priceMoveLabel: "SOL price move, percent",
  hedged: "Hedged",
  unhedged: "Unhedged",
  // venues
  venue: "Venue",
  fee: "Fee",
  carry: "Carry",
  depthOrCap: "Depth or cap",
  cap: "Cap",
  status: "Status",
  perpetual: "Perpetual",
  ready: "Ready",
  dataOnly: "Data only",
  noClosePath: "No close path",
  whyDataOnly: "Vault trading opens when its check passes",
  notInApp: "Not in the app yet",
  whyNoClose: "The app cannot build a close here right now",
  // proof/gates/p1.json: the AMM refuses. proof/ven04.json: a direct (bilateral) close needs the other portfolio's owner to co-sign.
  whyPercolatorNoClose: "Its market maker refuses the close. A direct close needs a second trader to sign it, which the web app cannot arrange.",
  // packages/venue-percolator status: both Round 4 markets (BTC, ETH) are resolved on mainnet; Round 5 is a new deployment.
  marketsClosed: "Markets closed",
  whyMarketsClosed: "Percolator settled its Round 4 markets. The app does not read Round 5 yet.",
  whyNotInApp: "The web app does not build trades here yet",
  unread: "Not read",
  whyUnread: "Its status could not be read.",
  needsSetup: "Needs setup",
  // packages/venue-phoenix onboarding: the member's wallet pays the trader account rent (proof/gates/x1a.json)
  whyNeedsSetup: "Phoenix opens a trading account for Vault 0 first. Your wallet pays about 0.0084 SOL of account rent; no vault funds move.",
  use: "Use",
  useLabel: (name: string) => `Plan the short on ${name}`,
  inUse: "In use",
  setUp: "Set up Phoenix",
  setupTitle: "Set up Phoenix",
  setupLine: "Register Vault 0 as a Phoenix trader",
  setupNote: "Your wallet signs and pays about 0.0084 SOL of account rent. Phoenix adds its signature and sends it. No vault funds move.",
  setupStart: "Sign with wallet",
  setupCheck: "Check the registration",
  setupBuilding: "Asking Phoenix for the registration",
  setupSigning: "Waiting for your wallet",
  setupWaiting: "Phoenix is registering Vault 0",
  setupDone: "Phoenix is ready for Vault 0",
  setupError: "Phoenix setup did not finish.",
  setupNoSigner: "This wallet cannot sign transactions.",
  // result
  shortNotional: "Short notional",
  collateral: "Collateral",
  leverage: "Leverage",
  liquidation: "Liquidation price",
  remaining: "Remaining net exposure",
  netSolExposure: "Net SOL exposure",
  now: "Now",
  after: "After",
  yearly: "yearly",
  createProposal: "Create proposal",
  pickRatio: "Pick a ratio above 0%",
  payNote: "Vault 0 pays the collateral. Both signers approve it first.",
  openingWallet: "Opening wallet",
  created: (index: string) => `Proposal #${index} created`,
  quoteError: "Jupiter did not return a quote.",
  quoteErrorAt: (name: string) => `${name} did not return a quote.`,
  atVenue: (size: string, name: string) => `${size} at ${name}`,
  depositFirst: "The short is the next proposal, once this one runs.",
  tryAgain: "Try again",
  // CR: words for states the spec lists without words
  watchOnly: "Connect a member key to create a proposal.",
  emptyTitle: "No SOL in the vaults",
  emptyLine: "Send SOL to Vault 0 to plan a hedge.",
  loadError: "The planner could not read the squadron. Reading again in a few seconds.",
  loadStopped: "The planner could not read the squadron.",
  resultWait: "The result shows once the squadron is read.",
  createError: "The proposal was not created.",
  lowerLeverage: "Lower leverage",
  raiseLeverage: "Raise leverage",
  whatIfLabel: "SOL held, what-if amount",
  signTitle: (index: string) => `Proposal #${index}`,
  signChecked: "Checked on this device",
  close: "Close",
} as const;

/** "50%" from an integer percent. */
export function ratioText(pct: number): string {
  return `${pct}%`;
}
