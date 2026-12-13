/**
 * @opensquadron/ui-web: Web component kit built on the design tokens.
 *
 * Other packages import this package by name, never by deep path.
 */
export { DESKTOP, kitCss, NARROW, TABLET } from "./styles.ts";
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
export { Glyph, GLYPH_NAMES } from "./components/glyph.ts";
export type { GlyphName } from "./components/glyph.ts";
export { Button, IconButton } from "./components/button.ts";
export type { ButtonProps, ButtonTone, IconButtonProps } from "./components/button.ts";
export { AckGate, HoldFace, HoldToConfirm, NothingToSign } from "./components/hold.ts";
export type { AckGateProps, HoldFaceProps, HoldPhase, HoldTone, HoldToConfirmProps, NothingReason } from "./components/hold.ts";
export { CheckChip, Checks, Chip, CountdownChip, KeeperTags, readingAge, Segmented, SettlementChip, SOURCE_NAMES, SourceChip, Tabs, Tag, TAGS, ToneTag } from "./components/tags.ts";
export type { CheckItem, CheckState, CheckTone, SegmentOption, TagId, TagTone, TagVariant } from "./components/tags.ts";
export { FlightStrip, Formation, Quorum } from "./components/strip.ts";
export type { FlightStripProps, FormationProps, StripSlotTestIds, StripState } from "./components/strip.ts";
export { Change, KeyText, LiveValue, Money, MoneyDisplay } from "./components/money.ts";
export { Arrows, arrowPositions, Chevrons, Loader, LOADER_CYCLE_MS, loaderEpoch, Mark, MemberVic, vicPlaces, WordMark } from "./components/brand.ts";
export type { ArrowState, VicMember } from "./components/brand.ts";
export { Sheet, SheetSurface } from "./components/sheet.ts";
export type { SheetProps, SheetSurfaceProps } from "./components/sheet.ts";
export { Explain, ExplainCard } from "./components/explain.ts";
export type { ExplainProps } from "./components/explain.ts";
export { AllocationBar, Gauge, MeterRows, PATTERNS, SectionHead, Sparkline, Table } from "./components/data.ts";
export type { Column, GaugeTick, MeterRow, Pattern, Segment, SparklineProps, TableProps } from "./components/data.ts";

export { Banner, DOTS_CYCLE_MS, dotsEpoch, EmptyState, KeyLine, KvRows, ResultHead, Seal, SendingDots, SetRow, SignatureRow, StatusBlock, Step, Steps } from "./components/rows.ts";
export type { BannerTone, KvRow, SignatureRowProps, StatusTone, StepState } from "./components/rows.ts";
export { Range, snapToDetent, Tape, tapePercent } from "./components/tape.ts";
export type { RangeProps, TapeProps } from "./components/tape.ts";
export { Dock, DockRow, Toast, TOAST_MS, useToast } from "./components/dock.ts";
export type { DockProps, ToastProps } from "./components/dock.ts";
export { Skeleton, SkeletonArea } from "./components/skeleton.ts";
export type { SkeletonKind, SkeletonProps } from "./components/skeleton.ts";
export { VenueCard, VenueCards } from "./components/venue.ts";
export type { VenueCardProps, VenueFact } from "./components/venue.ts";
export { DetailColumn } from "./components/layout.ts";
