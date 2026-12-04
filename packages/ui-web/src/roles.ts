/**
 * Token roles the kit reads, by their names in docs/design/profile/DESIGN-PROFILE.md.
 *
 * A role maps to the CSS variable the token generators write (`color.you.wash` -> `--color-you-wash`,
 * `motion.sheetMs` -> `--motion-sheet`). Token version 4 (Onyx) holds every role the kit reads, so
 * nothing carries a fallback any more; `PENDING_ROLES` stays, empty, for code that still names it.
 */

/** Roles not yet in tokens.json, with a fallback. Empty since tokens version 4. */
export const PENDING_ROLES = {} as const satisfies Record<string, string>;

/** Roles the kit reads; every one is in tokens.json. */
export const PRESENT_ROLES = [
  "color.surface.base",
  "color.surface.raised",
  "color.surface.inset",
  "color.surface.overlay",
  "color.surface.glass",
  "color.surface.sunken",
  "color.surface.field",
  "color.line.subtle",
  "color.line.strong",
  "color.line.emphasis",
  "color.line.tick",
  "color.line.marker",
  "color.text.primary",
  "color.text.secondary",
  "color.text.muted",
  "color.text.inverse",
  "color.you.base",
  "color.you.wash",
  "color.you.text",
  "color.you.strong",
  "color.you.line",
  "color.machine.base",
  "color.machine.wash",
  "color.machine.hatch",
  "color.cleared.base",
  "color.cleared.surface",
  "color.cleared.text",
  "color.caution.base",
  "color.caution.surface",
  "color.caution.text",
  "color.stop.base",
  "color.stop.surface",
  "color.stop.text",
  "color.verdict.pass",
  "color.verdict.passWash",
  "color.verdict.review",
  "color.verdict.reviewWash",
  "color.verdict.stop",
  "color.verdict.stopWash",
  "color.pnl.up",
  "color.pnl.down",
  "color.signer.signed",
  "color.signer.open",
  "color.signer.rejected",
  "color.focus",
  "color.pressed",
  "color.scrim",
  "color.chart.area",
  "font.family.sans",
  "font.family.mono",
  "font.family.brand",
  "font.numeric",
  "font.size.sm",
  "font.weight.light",
  "font.weight.regular",
  "font.weight.medium",
  "font.weight.semibold",
  "font.weight.bold",
  "space.1",
  "space.2",
  "space.3",
  "space.4",
  "space.5",
  "space.6",
  "space.7",
  "radius.sm",
  "radius.md",
  "radius.lg",
  "radius.pill",
  "radius.toast",
  "radius.segment",
  "radius.segmentThumb",
  "radius.tag",
  "radius.inner",
  "stroke.hairline",
  "stroke.emphasis",
  "stroke.focus",
  "stroke.focusOffset",
  "stroke.indicator",
  "stroke.icon",
  "stroke.chart",
  "stroke.signerOpen",
  "stroke.arrowhead",
  "elevation.card",
  "elevation.lift",
  "elevation.toast",
  "layout.controlHeight",
  "layout.controlHeightSmall",
  "layout.holdHeight",
  "layout.chipHeight",
  "layout.tagHeight",
  "layout.touchTarget",
  "layout.touchTargetIos",
  "layout.contentMax",
  "layout.tabbarHeight",
  "layout.icon",
  "layout.iconSmall",
  "layout.iconButton",
  "layout.avatar",
  "layout.gutter",
  "layout.gutterWide",
  "layout.gutterTablet",
  "layout.readingMax",
  "layout.detailMax",
  "layout.stripEdge",
  "layout.cardPadding",
  "layout.groupGap",
  "layout.sectionGapPhone",
  "layout.sectionHeadGap",
  "motion.pressMs",
  "motion.fastMs",
  "motion.hoverMs",
  "motion.normalMs",
  "motion.sheetMs",
  "motion.exitMs",
  "motion.dialogMs",
  "motion.scrimMs",
  "motion.toastMs",
  "motion.stampMs",
  "motion.highlightMs",
  "motion.holdToConfirmMs",
  "motion.holdToConfirmLongMs",
  "motion.holdReleaseMs",
  "motion.pressScale",
  "motion.pressScaleIcon",
  "motion.pressScaleChip",
  "motion.pressScaleHold",
  "motion.viewInMs",
  "motion.viewOutMs",
  "motion.viewInShift",
  "motion.viewOutShift",
  "motion.ease.out",
  "motion.ease.inOut",
  "motion.ease.exit",
  "splash.dartRise",
  "splash.dartFlyMs",
  "splash.dart1DelayMs",
  "splash.dart2DelayMs",
  "splash.dart3DelayMs",
  "splash.dart4DelayMs",
  "splash.easeFly",
  "formation.cell",
  "formation.gap",
  "formation.strokeOpen",
  "formation.strokeYou",
  "signer.cell",
  "signer.gap",
  "signer.height",
  "signer.heightLarge",
] as const;

export type PendingRole = keyof typeof PENDING_ROLES;
export type PresentRole = (typeof PRESENT_ROLES)[number];
export type Role = PendingRole | PresentRole;

function kebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/** The CSS variable a role is written to, following the token generators' naming. */
export function cssVar(role: string): string {
  const parts = role.split(".");
  const [group, ...rest] = parts;
  const last = rest[rest.length - 1] ?? "";
  if (last.endsWith("Ms")) rest[rest.length - 1] = last.slice(0, -2);
  if (group === "space") return `--spacing-${rest.map(kebab).join("-")}`;
  if (group === "font" && rest[0] === "family") return `--font-${rest.slice(1).map(kebab).join("-")}`;
  if (group === "font" && rest[0] === "size") return `--text-${rest.slice(1).map(kebab).join("-")}`;
  if (group === "font" && rest[0] === "numeric") return "--font-numeric";
  return `--${[group ?? "", ...rest].map(kebab).join("-")}`;
}

/** `var(--role)`. */
export function v(role: Role): string {
  const fallback = (PENDING_ROLES as Record<string, string>)[role];
  return fallback === undefined ? `var(${cssVar(role)})` : `var(${cssVar(role)}, ${fallback})`;
}

/** A type role: family, size, weight, width, line height, tracking and case. */
export type TypeRole =
  | "display"
  | "metric"
  | "title"
  | "pageTitle"
  | "detailTitle"
  | "figure"
  | "value"
  | "heading"
  | "placard"
  | "body"
  | "bodySmall"
  | "label"
  | "caption"
  | "button"
  | "buttonSmall"
  | "tabLabel"
  | "tableHead"
  | "badge"
  | "callsign"
  | "mono"
  | "identifier"
  | "monoData"
  | "monoSmall"
  | "tag"
  | "squadName"
  | "memberLine"
  | "memberName"
  | "memberCount";

/** Type roles not in tokens.json. Empty since tokens version 4. */
export const PENDING_TYPE: Partial<Record<TypeRole, { family: "sans" | "mono"; size: string; weight: string; width: string; lineHeight: string; tracking: string; case: string }>> = {};

/** CSS declarations for a type role. */
export function typeCss(role: TypeRole): string {
  const name = `--type-${kebab(role)}`;
  const f = (prop: string) => `var(${name}-${prop})`;
  return [
    `font-family:${f("family")}`,
    `font-size:${f("size")}`,
    `font-weight:${f("weight")}`,
    `font-stretch:${f("width")}`,
    `line-height:${f("line-height")}`,
    `letter-spacing:${f("tracking")}`,
    `text-transform:${f("case")}`,
  ].join(";");
}
