/**
 * Every word S15 puts on screen. There is no S15 file in docs/design/screens yet, so this table is
 * the proposed "On-screen words" section: it moves there, and a reviewer changes it there
 * (change request to the screen specs). Decoded action titles come only from the wording table in
 * @opensquadron/decode; this file adds nothing for them.
 */
export const W = {
  title: "Activity",
  loading: "Loading activity…",
  executions: "Executed proposals",
  exportCsv: "Export CSV",
  exportJson: "Export JSON",
  exportNote: "Exports follow the filters.",

  kindAll: "All",
  kindSend: "Send",
  kindSwap: "Swap",
  kindHedge: "Hedge",
  kindSettings: "Settings",
  vault: (i: number) => `Vault ${i}`,
  filterKind: "Kind",
  filterVault: "Vault",

  loaded: (shown: number, total: number) =>
    `${shown === total ? "" : `${shown} of `}${total} ${total === 1 ? "execution" : "executions"} loaded`,
  count: (shown: number, total: number) => (shown === total ? `${total} executed` : `${shown} of ${total} executed`),
  today: "Today",

  thisSquadron: "This squadron",
  noCounterparty: "No counterparty",
  usdThen: "USD at the time",
  noUsd: "No price at the time",
  fill: "Fill",
  noAmount: "No amount",

  addLabel: "Add label",
  editLabel: "Label",
  labelTitle: "Label this row",
  labelField: "Label",
  labelHint: "Saved on this device for this account and squadron. Choose Include local labels to add it to a download.",
  save: "Save",
  remove: "Remove label",
  cancel: "Cancel",

  emptyTitle: "No executed proposals yet",
  emptyLine: "Executed proposals show here with their date, amount and signature.",
  emptyFilteredTitle: "Nothing matches these filters",
  emptyFilteredLine: "Clear the filters to see every executed proposal.",
  emptyAction: "Proposals",
  showAll: "Show all",
  readError: "Could not read activity from either endpoint.",
  tryAgain: "Try again",
  refresh: "Refresh",
  refreshFailed: "Could not refresh. Showing what was read before.",
  showingBefore: "Showing what was read before.",

  rentTitle: "Rent to reclaim",
  rentLine: (to: string) => `Closed proposals keep a rent deposit. It goes to ${to}.`,
  rentNoCollector: "This squadron has no rent collector. Set one with a settings proposal first.",
  rentWatch: "Watching only. Connect a wallet to reclaim.",
  rentNone: "No closed proposals hold rent.",
  reclaim: "Reclaim",
  reclaimed: "Reclaimed",
  rentFor: (index: string) => `Reclaim rent of proposal ${index}`,

  statusExecuted: "Executed",
  statusRejected: "Rejected",
  statusCancelled: "Cancelled",
  statusStale: "Stale",

  // The reclaim sheet.
  sheetTitle: "Reclaim rent",
  sheetRentTo: "Rent goes to",
  sheetFeeBy: "Network fee paid by",
  sheetYou: "You",
  sheetConnect: "Connect a wallet to reclaim",
  sheetClosed: "Already closed. Nothing to reclaim.",
  sheetOpen: "This proposal can still run. Cancel it first.",
  sheetNoCollector: "This squadron has no rent collector. Nothing to sign.",
  sheetBatch: "Batch proposals close in another step. Nothing to sign.",
  sheetChecking: "Checking both endpoints",
  sheetWallet: (wallet: string) => `Confirm in ${wallet}`,
  sheetSending: "Sending",
  sheetDone: "Rent reclaimed",
  sheetNotSent: "Not sent",
  sheetFailed: "Failed",
  sheetWalletClosed: "The wallet closed before signing.",
  sheetNetworkRefused: "The network refused the transaction.",
  sheetNothingToSign: "Nothing to sign.",
  holdIdle: "Hold to reclaim rent",
  holdHolding: "Keep holding",
  holdDone: "Opening wallet",
  holdAccessible: (index: string) => `Hold to reclaim rent of proposal ${index}`,
  back: "Back",
  done: "Done",
  signature: "Signature",
} as const;

export const VENUE_WORDS = { jupiter: "Jupiter Perps", percolator: "Percolator", phoenix: "Phoenix" } as const;

export const KIND_FILTERS = ["all", "send", "swap", "hedge", "settings", "batch"] as const;
export const KIND_WORD: Record<(typeof KIND_FILTERS)[number], string> = {
  all: W.kindAll,
  send: W.kindSend,
  swap: W.kindSwap,
  hedge: W.kindHedge,
  settings: W.kindSettings,
  batch: "Batch",
};
