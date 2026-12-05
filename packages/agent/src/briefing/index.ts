/**
 * @opensquadron/agent / briefing
 *
 * Pure browser-safe briefing computation, escaping, formatting, and five-section rendering
 * (PLAN section 3.7, screen S25). File storage and the server duty runner live in `./server.ts`.
 */
export {
  briefingIdFromTime,
  buildBriefing,
  captureBaseline,
  renderBriefing,
  renderBriefingText,
  writeTemplateSummary,
} from "./compute.ts";
export {
  escapeOutsideText,
  safeAssetLabel,
  safeMemo,
  sanitizeAssetRef,
  sanitizeSummaryText,
} from "./escape.ts";
export {
  BRIEFING_SECTION_TITLES,
  COINGECKO_ATTRIBUTION,
  SOURCE_LABELS,
  formatAge,
  formatAgentRow,
  formatBreachValue,
  formatBriefingTimestampUtc,
  formatChangeRow,
  formatExactFixed,
  formatPendingRow,
  formatProvenanceLabel,
  formatRuleLabel,
  formatRuleValue,
  formatRunway,
  formatShortDateUtc,
  formatSignedPct,
  formatSignedTokenAmount,
  formatSourcesList,
  formatUsd,
  provenanceFromReading,
} from "./format.ts";
export type { ExactRounding } from "./format.ts";
export type {
  BaselineProposalState,
  BriefingAttribution,
  BriefingAuditCheck,
  BriefingBaseline,
  BriefingFigure,
  BriefingGap,
  BriefingInput,
  BriefingMarketInput,
  BriefingSectionId,
  BriefingSectionTitle,
  BriefingStore,
  BriefingSummaryFacts,
  FigureProvenance,
  ListBriefingsOptions,
  RenderedBriefing,
  RenderedBriefingRow,
  RenderedBriefingSection,
  StoredBriefing,
} from "./types.ts";
