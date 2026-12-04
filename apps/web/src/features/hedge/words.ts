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
  whyNoClose: "The venue refuses to close a vault position",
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
  tryAgain: "Try again",
  // CR: words for states the spec lists without words
  watchOnly: "Connect a member key to create a proposal.",
  emptyTitle: "No SOL in the vaults",
  emptyLine: "Send SOL to Vault 0 to plan a hedge.",
  loadError: "The planner could not read the squadron.",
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
