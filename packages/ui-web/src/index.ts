/**
 * @opensquadron/ui-web: Web component kit built on the design tokens.
 *
 * Other packages import this package by name, never by deep path.
 */
export { kitCss } from "./styles.ts";
export { PENDING_ROLES, PRESENT_ROLES, cssVar, v as roleVar } from "./roles.ts";
export type { Role, PendingRole, PresentRole, TypeRole } from "./roles.ts";

export {
  MINUS,
  NBSP,
  clampPercent,
  compareExact,
  decimalParts,
  keepUnits,
  leverage,
  percent,
  rawToExact,
  shareOf,
  sumExact,
  tokenAmount,
  tokenFromRaw,
  tokenPlaces,
  usd,
  usdParts,
} from "./format/number.ts";
export type { DecimalParts, Rounding, SignStyle } from "./format/number.ts";
export { age, clock, countdown, shortKey } from "./format/time.ts";
export { formation, holdLabels, holdProgress, sparkGeometry } from "./logic.ts";
export type { DartState, FormationInput, FormationModel, HoldLabels, HoldVerb, SparkGeometry } from "./logic.ts";

export { KitStyles } from "./components/styles.ts";
export { Glyph } from "./components/glyph.ts";
export type { GlyphName } from "./components/glyph.ts";
export { Button, IconButton } from "./components/button.ts";
export type { ButtonProps, ButtonTone, IconButtonProps } from "./components/button.ts";
export { AckGate, HoldFace, HoldToConfirm, NothingToSign } from "./components/hold.ts";
export type { AckGateProps, HoldFaceProps, HoldPhase, HoldToConfirmProps, NothingReason } from "./components/hold.ts";
export { CheckChip, Chip, CountdownChip, KeeperTags, SettlementChip, SOURCE_NAMES, SourceChip, Tag, TAGS, ToneTag } from "./components/tags.ts";
export type { CheckTone, TagId, TagTone } from "./components/tags.ts";
export { FlightStrip, Formation } from "./components/strip.ts";
export type { FlightStripProps, FormationProps, StripState } from "./components/strip.ts";
export { KeyText, LiveValue, Money, MoneyDisplay } from "./components/money.ts";
export { Sheet, SheetSurface } from "./components/sheet.ts";
export type { SheetProps, SheetSurfaceProps } from "./components/sheet.ts";
export { Explain, ExplainCard } from "./components/explain.ts";
export type { ExplainProps } from "./components/explain.ts";
export { AllocationBar, Gauge, MeterRows, PATTERNS, SectionHead, Sparkline, Table } from "./components/data.ts";
export type { Column, MeterRow, Pattern, Segment, SparklineProps, TableProps } from "./components/data.ts";
