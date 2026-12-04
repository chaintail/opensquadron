/**
 * Detail panels on S10 (PLAN section 4.2 and section 4.6). The order is fixed; a panel renders
 * when its folder exists and it has data.
 */
import { z } from "zod";
import { FindingSchema } from "./market.ts";
import type { Finding } from "./market.ts";
import { ProposalViewSchema } from "./squads.ts";
import type { ProposalView } from "./squads.ts";

export type DetailPanelId = "venue" | "intel" | "why";
export const DETAIL_PANEL_ORDER: DetailPanelId[] = ["venue", "intel", "why"];

/**
 * `run` is the agent run record of section 4.2 (`AgentRunRecord`), declared by the agentic contracts
 * (contracts-agentic-v1). Core cannot name it without depending on that later tag, so the run type is a
 * parameter: the agentic contracts export `DetailPanelInput<AgentRunRecord>` for the `why` panel.
 */
export interface DetailPanelInput<Run = unknown> {
  proposal: ProposalView;
  findings?: Finding[];
  run?: Run;
}

/** Folder convention per surface (section 4.6). */
export const DETAIL_PANEL_FOLDERS = {
  web: "apps/web/src/panels/<DetailPanelId>/panel.tsx",
  android: "panel/<DetailPanelId>/Panel.kt",
} as const;

/** Places panels in `DETAIL_PANEL_ORDER`, keeping only the ids that are present. */
export function orderPanels<T extends { id: DetailPanelId }>(panels: readonly T[]): T[] {
  return DETAIL_PANEL_ORDER.flatMap((id) => panels.filter((p) => p.id === id));
}

export const DetailPanelIdSchema = z.enum(["venue", "intel", "why"]);
/** The core part of the input; `run` is validated by the agentic contracts. */
export const DetailPanelInputSchema = z.object({
  proposal: ProposalViewSchema,
  findings: z.array(FindingSchema).optional(),
  run: z.unknown().optional(),
});
