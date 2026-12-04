/**
 * Token roles the kit reads, by their names in docs/design/screens/cut1/README.md.
 *
 * A role maps to the CSS variable the token generators write (`color.you.wash` -> `--color-you-wash`,
 * `motion.sheetMs` -> `--motion-sheet`). Roles that are not in packages/ui-tokens yet carry the
 * reference entry's value as a fallback; the kit follows the token file as soon as the role lands.
 */

/** Roles not yet in tokens.json, with the reference entry's value. */
export const PENDING_ROLES = {
  "color.surface.sunken": "#EAE6DB",
  "color.you.wash": "#E2E9F8",
  "color.machine.wash": "#F5E2ED",
  "color.verdict.passWash": "#DCEDE2",
  "color.verdict.reviewWash": "#F6E7CA",
  "color.verdict.stopWash": "#F7DDD6",
  "layout.gutter": "16px",
  "layout.gutterWide": "40px",
  "layout.readingMax": "520px",
  /** Desktop dialog and sign sheet width. Change request to D-01: not in tokens.json yet. */
  "layout.dialogWidth": "520px",
  /** Maximum width of a detail column (S10, the S11 page); reference `.qdetail .dwrap`. */
  "layout.detailMax": "780px",
  "layout.stripEdge": "6px",
  "motion.sheetMs": "320ms",
  "motion.exitMs": "200ms",
  "motion.highlightMs": "900ms",
  "motion.holdToConfirmLongMs": "2400ms",
  "motion.ease.out": "cubic-bezier(.2,.7,.1,1)",
  "motion.ease.inOut": "cubic-bezier(.65,0,.35,1)",
} as const;

/** Roles the kit reads that tokens.json already holds. */
export const PRESENT_ROLES = [
  "color.surface.base",
  "color.surface.raised",
  "color.surface.inset",
  "color.surface.overlay",
  "color.surface.glass",
  "color.line.subtle",
  "color.line.strong",
  "color.line.tick",
  "color.text.primary",
  "color.text.secondary",
  "color.text.muted",
  "color.text.inverse",
  "color.you.base",
  "color.machine.base",
  "color.verdict.pass",
  "color.verdict.review",
  "color.verdict.stop",
  "color.pnl.up",
  "color.pnl.down",
  "color.focus",
  "font.family.sans",
  "font.family.mono",
  "font.numeric",
  "font.size.sm",
  "font.weight.regular",
  "font.weight.medium",
  "font.weight.semibold",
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
  "stroke.hairline",
  "stroke.emphasis",
  "stroke.focus",
  "stroke.indicator",
  "elevation.card",
  "elevation.lift",
  "layout.controlHeight",
  "layout.controlHeightSmall",
  "layout.chipHeight",
  "layout.tagHeight",
  "layout.touchTarget",
  "layout.touchTargetIos",
  "layout.contentMax",
  "layout.tabbarHeight",
  "layout.icon",
  "layout.iconSmall",
  "layout.iconButton",
  "motion.fastMs",
  "motion.normalMs",
  "motion.holdToConfirmMs",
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

/** `var(--role)`, with the entry's value as the fallback while the role is pending. */
export function v(role: Role): string {
  const fallback = (PENDING_ROLES as Record<string, string>)[role];
  return fallback === undefined ? `var(${cssVar(role)})` : `var(${cssVar(role)}, ${fallback})`;
}

/** A type role: family, size, weight, width, line height, tracking and case. */
export type TypeRole =
  | "display"
  | "title"
  | "figure"
  | "heading"
  | "placard"
  | "body"
  | "label"
  | "caption"
  | "mono"
  | "monoSmall"
  | "tag";

/** Type roles not in tokens.json yet, with the entry's values. */
export const PENDING_TYPE: Partial<Record<TypeRole, { family: "sans" | "mono"; size: string; weight: string; width: string; lineHeight: string; tracking: string; case: string }>> = {
  title: { family: "sans", size: "28px", weight: "760", width: "122%", lineHeight: "1.05", tracking: "-0.012em", case: "none" },
  mono: { family: "mono", size: "12.5px", weight: "380", width: "87.5%", lineHeight: "1.3", tracking: "-0.01em", case: "none" },
};

/** CSS declarations for a type role. */
export function typeCss(role: TypeRole): string {
  const name = `--type-${kebab(role)}`;
  const p = PENDING_TYPE[role];
  const f = (prop: string, fallback?: string) => (fallback === undefined ? `var(${name}-${prop})` : `var(${name}-${prop}, ${fallback})`);
  const family = p ? `var(--font-${p.family})` : undefined;
  return [
    `font-family:${f("family", family)}`,
    `font-size:${f("size", p?.size)}`,
    `font-weight:${f("weight", p?.weight)}`,
    `font-stretch:${f("width", p?.width)}`,
    `line-height:${f("line-height", p?.lineHeight)}`,
    `letter-spacing:${f("tracking", p?.tracking)}`,
    `text-transform:${f("case", p?.case)}`,
  ].join(";");
}
