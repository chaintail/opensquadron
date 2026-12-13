/** Shared by the sheet and its small, read-only receipt parser. */
export const SHEET_ACTIONS = ["approve", "reject", "cancel", "execute", "approveAndExecute"] as const;
export type SheetAction = (typeof SHEET_ACTIONS)[number];
