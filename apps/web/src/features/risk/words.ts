/**
 * S21 Risk: every word on the screen, from docs/design/screens/cut1/S21-risk.md ("On-screen words").
 * Words marked "request" are not in that list yet; they are change requests to the spec file.
 */
export const W = {
  title: "Risk",
  nav: "Net asset value",
  reserves: "Liquid reserves",
  runway: "Runway",
  edit: "Edit",
  spend: "Monthly spend",
  save: "Save",
  setSpend: "Set spend",
  leverage: "Leverage",
  venues: "Held at venues",
  exposure: "Exposure",
  gross: "Gross",
  net: "Net",
  ofNav: "of NAV",
  spot: "Spot",
  perp: "Perp",
  planHedge: "Plan a hedge",
  concentration: "Concentration",
  margin: "Margin",
  marginUse: "Margin use",
  stress: "Stress",
  scenario: "Scenario",
  solMove: "SOL move",
  navAfter: "NAV after",
  change: "Change",
  positions: "Positions",
  error: "Could not compute risk from the latest read.",
  retry: "Try again",
  months: "months",
  /** request: a line under Exposure when nothing is held. */
  emptyExposure: "No exposure yet",
  /** request: the line that fills the empty exposure block. */
  emptyHow: "Assets and positions appear here once the vault holds them.",
  /** request: the review line on a concentration over half of NAV. */
  highConcentration: "High concentration",
  /** request: accessible name of the cancel control beside Save. */
  cancel: "Cancel",
  /** request: prefix of the stale line, "Showing values from 14:02." */
  showing: "Showing values from",
  /** request: tag on a read older than the stale limit, "3 min old". */
  old: "old",
} as const;
