/**
 * The tables of docs/design/profile/DESIGN-PROFILE.md that carry numbers: colour roles with their
 * measured contrast, type roles, and layout. They are generated from tokens.json and written
 * between `<!-- generated:<name> -->` markers, so the profile cannot drift from the tokens.
 */
import { THEMES, at, composite, contrast, isColour, isTranslucent, kebab, leaves, num, themed, typeRoles, type Theme, type TokenTree } from "../model.ts";

/**
 * text: words, 4.5:1. graphic: icons, control edges, focus ring, 3:1. cue: a status fill that Onyx
 * always draws beside its word or a shape of its own (health shapes, check glyphs); measured against
 * 3:1 and reported, not enforced, because the values are Onyx's own. structure: rules and ticks,
 * reported without a minimum.
 */
export type Need = "text" | "graphic" | "cue" | "structure";

export interface Pairing {
  readonly role: string;
  readonly need: Need;
  readonly against: readonly string[];
}

const PAGE = [
  "color.surface.base",
  "color.surface.raised",
  "color.surface.field",
  "color.surface.secondary",
  "color.surface.sunken",
  "color.surface.inset",
];
const WASHES = [
  "color.you.surface",
  "color.you.wash",
  "color.machine.surface",
  "color.machine.wash",
  "color.cleared.surface",
  "color.verdict.passWash",
  "color.caution.surface",
  "color.verdict.reviewWash",
  "color.stop.surface",
  "color.verdict.stopWash",
];
const SHEET = ["color.surface.base", "color.surface.raised"];

/** Where each colour role is drawn on the Onyx page, and what it must reach there. */
export const PAIRINGS: readonly Pairing[] = [
  { role: "color.text.primary", need: "text", against: [...PAGE, "color.surface.overlay", ...WASHES] },
  { role: "color.text.secondary", need: "text", against: [...PAGE, "color.surface.overlay", ...WASHES] },
  { role: "color.text.muted", need: "text", against: [...PAGE, "color.surface.overlay"] },
  { role: "color.text.inverse", need: "text", against: ["color.text.primary", "color.you.base", "color.you.strong", "color.verdict.stop"] },
  { role: "color.you.text", need: "text", against: [...PAGE, "color.you.surface", "color.you.wash"] },
  { role: "color.you.strong", need: "text", against: [...SHEET, "color.you.surface"] },
  { role: "color.machine.text", need: "text", against: [...PAGE, "color.machine.surface", "color.machine.wash"] },
  { role: "color.machine.strong", need: "text", against: [...PAGE, "color.machine.surface"] },
  { role: "color.cleared.text", need: "text", against: [...PAGE, "color.cleared.surface"] },
  { role: "color.caution.text", need: "text", against: [...PAGE, "color.caution.surface"] },
  { role: "color.stop.text", need: "text", against: [...PAGE, "color.stop.surface"] },
  { role: "color.verdict.pass", need: "text", against: [...PAGE, "color.verdict.passWash"] },
  { role: "color.verdict.review", need: "text", against: [...PAGE, "color.verdict.reviewWash"] },
  { role: "color.verdict.stop", need: "text", against: [...PAGE, "color.verdict.stopWash"] },
  { role: "color.pnl.up", need: "text", against: PAGE },
  { role: "color.pnl.down", need: "text", against: PAGE },
  { role: "color.focus", need: "graphic", against: PAGE },
  { role: "color.icon.primary", need: "graphic", against: PAGE },
  { role: "color.icon.secondary", need: "graphic", against: PAGE },
  { role: "color.icon.muted", need: "graphic", against: PAGE },
  { role: "color.line.marker", need: "graphic", against: PAGE },
  { role: "color.you.base", need: "graphic", against: [...PAGE, "color.you.wash"] },
  { role: "color.machine.base", need: "graphic", against: [...PAGE, "color.machine.wash"] },
  { role: "color.signer.signed", need: "graphic", against: SHEET },
  { role: "color.signer.yourSlot", need: "graphic", against: SHEET },
  { role: "color.signer.cleared", need: "graphic", against: SHEET },
  { role: "color.signer.gate", need: "graphic", against: SHEET },
  { role: "color.brand.mark", need: "graphic", against: ["color.brand.tile"] },
  { role: "color.cleared.base", need: "cue", against: SHEET },
  { role: "color.caution.base", need: "cue", against: SHEET },
  { role: "color.stop.base", need: "cue", against: SHEET },
  { role: "color.signer.rejected", need: "cue", against: SHEET },
  { role: "color.signer.open", need: "structure", against: SHEET },
  { role: "color.line.subtle", need: "structure", against: SHEET },
  { role: "color.line.strong", need: "structure", against: SHEET },
  { role: "color.line.emphasis", need: "structure", against: SHEET },
  { role: "color.line.tick", need: "structure", against: SHEET },
  { role: "color.you.line", need: "structure", against: SHEET },
];

/** Translucent roles laid over the page or a card, never measured on their own. */
export const OVERLAYS = ["color.surface.glass", "color.machine.hatch", "color.pressed", "color.scrim", "color.chart.area"];

export const MINIMUM: Record<Need, number> = { text: 4.5, graphic: 3, cue: 3, structure: 0 };

function colourAt(tokens: TokenTree, role: string): string {
  const v = at(tokens, role.split("."));
  if (!isColour(v)) throw new Error(`${role} is not a colour`);
  return v;
}

/**
 * Contrast of `fg` on `bg` as drawn. A translucent `bg` (a wash) is measured over both the page and a
 * card, a translucent `fg` (a rule) over the opaque `bg`; the lower ratio counts.
 */
function drawn(tokens: TokenTree, fg: string, bg: string): number {
  const unders = isTranslucent(bg) ? SHEET.map((s) => composite(bg, colourAt(tokens, s))) : [bg];
  return Math.min(...unders.map((u) => contrast(isTranslucent(fg) ? composite(fg, u) : fg, u)));
}

export interface Measured {
  readonly theme: Theme;
  readonly role: string;
  readonly need: Need;
  readonly value: string;
  readonly ratios: readonly { readonly against: string; readonly ratio: number }[];
  readonly lowest: number;
  readonly pass: boolean;
}

export function measure(tokens: TokenTree, theme: Theme = "night"): Measured[] {
  const t = themed(tokens, theme);
  return PAIRINGS.map((p) => {
    const value = colourAt(t, p.role);
    const ratios = p.against.map((against) => ({ against, ratio: drawn(t, value, colourAt(t, against)) }));
    const lowest = Math.min(...ratios.map((r) => r.ratio));
    return { theme, role: p.role, need: p.need, value, ratios, lowest, pass: lowest >= MINIMUM[p.need] };
  });
}

/** Two decimals, rounded down, so a printed ratio never claims more than was measured. */
function ratio(n: number): string {
  return (Math.floor(n * 100) / 100).toFixed(2);
}

function short(role: string): string {
  return role.replace(/^color\./, "");
}

const NEEDS: Record<Need, string> = { text: "4.5 (text)", graphic: "3 (graphic)", cue: "3 (with its word)", structure: "none (structure)" };

function result(m: Measured): string {
  if (m.need === "structure") return "reported";
  if (m.need === "cue") return m.pass ? "pass" : "below 3, beside its word";
  return m.pass ? "pass" : "FAIL";
}

export function colourTable(tokens: TokenTree): string {
  const [night, day] = THEMES.map((th) => measure(tokens, th));
  const rows = (night ?? []).map((n, i) => {
    const d = (day ?? [])[i];
    if (!d) throw new Error("day measurement missing");
    const against = (m: Measured) => m.ratios.map((r) => `${short(r.against)} ${ratio(r.ratio)}`).join(", ");
    return `| \`${short(n.role)}\` | ${NEEDS[n.need]} | \`${n.value}\` | ${ratio(n.lowest)} | ${result(n)} | \`${d.value}\` | ${ratio(d.lowest)} | ${result(d)} | night: ${against(n)}; day: ${against(d)} |`;
  });
  return [
    "| Role | Needs | Night | Lowest | Result | Day | Lowest | Result | Measured against |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

export const TYPE_USE: Record<string, string> = {
  display: "The one number a screen answers: net asset value (Onyx .t-display)",
  metric: "Figures in a stat block: reserves, runway, exposure (.stat .v)",
  title: "Page title in screen specs; the values of pageTitle",
  pageTitle: "Screen title (.ph h1)",
  detailTitle: "Proposal title on the detail screen (.dh h1)",
  figure: "A key figure beside a chart or in a venue head (.vstats .v, .quorum .q)",
  value: "Amounts at the end of a row (.prow .am, .arow .va)",
  heading: "Section heads and sheet sections (.sh h2, .t-head)",
  squadName: "Squadron name in the header, over the member count (Garnet's header, restated)",
  rowTitle: "Proposal row title, two lines at most (.prow .ti)",
  label: "Row, check and member names (.t-label)",
  body: "Running text and the decoded sentences (.t-body)",
  bodySmall: "Callouts, banners, popovers, the count's unit (.banner .bd, .pop)",
  caption: "Secondary line under a name or value (.t-cap, .prow .me)",
  button: "Button labels (.btn); the hold label is 700 17 px (.hold .lb)",
  buttonSmall: "Small button labels (.btn.sm)",
  placard: "Eyebrows and detail section heads (.t-eye, .sec>h3)",
  tabLabel: "Phone tab bar labels (.tab)",
  tableHead: "Table column heads (.tbl th)",
  tag: "Tags and chips (.tag)",
  wordmark: "Word mark, heavy half (SQUADRON), Topaz's lettering",
  wordmarkLight: "Word mark, light half (OPEN), Topaz's lettering",
  wordmarkSplash: "Word mark on the loading screen, heavy half (Topaz's splash)",
  wordmarkSplashLight: "Word mark on the loading screen, light half (Topaz's splash)",
  callsign: "Proposal number in a row's meta line (.prow .num)",
  mono: "Addresses, signatures, program ids in screen specs; the values of identifier",
  identifier: "Addresses, program ids, signatures, with copy (.key)",
  monoData: "Keys beside an avatar, exact facts in a row (.keychip .mono)",
  monoField: "A full key in groups of four (.keyfull)",
  monoSmall: "Provider ages and small machine values (.tag.prov .mono)",
  monoMicro: "Smallest machine values; Onyx's smallest mono size is 12 px",
  raw: "Raw instruction data in hex (.rawb .hex)",
  badge: "Count badges on tabs, nav items and section heads (.bdg, .cnt)",
  memberLine: "The member count line in the header (Garnet's header, restated)",
  memberName: "Member names under the formation at the top of the squadron page (Garnet, restated)",
  memberCount: "\"2 of 3\" under the formation at the top of the squadron page (Garnet, restated)",
};

export function typeTable(tokens: TokenTree): string {
  const rows = typeRoles(tokens).map(([name, r]) => {
    const sizes = [`${num(r.size)}`, r.sizeDesktop === undefined ? "" : `desktop ${num(r.sizeDesktop)}`, r.sizeNarrow === undefined ? "" : `narrow ${num(r.sizeNarrow)}`]
      .filter((s) => s !== "")
      .join(", ");
    const family = r.family === "sans" ? "OS Sans (Lato)" : r.family === "mono" ? "OS Mono (DejaVu Sans Mono)" : "Archivo";
    return `| \`type.${name}\` | ${family} | ${sizes} | ${num(r.weight)} | ${num(r.width)}% | ${num(r.lineHeight)} | ${num(r.tracking)} em | ${r.uppercase ? "upper" : "as written"} | ${TYPE_USE[name] ?? ""} |`;
  });
  return [
    "| Role | Family | Size px (phone; desktop; narrow) | Weight | Width | Line height | Tracking | Case | Used for |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

export function layoutTable(tokens: TokenTree): string {
  const rows = leaves(tokens)
    .filter((l) => l.path[0] === "layout" || l.path[0] === "space" || l.path[0] === "radius" || l.path[0] === "stroke")
    .map((l) => `| \`${l.path.join(".")}\` | ${typeof l.value === "number" ? `${num(l.value)} px` : l.value} | \`--${l.path[0] === "space" ? "spacing" : kebab(l.path[0] ?? "")}-${kebab(l.path.slice(1).join("-"))}\` |`);
  return ["| Token | Value | CSS variable |", "| --- | --- | --- |", ...rows].join("\n");
}

export const TABLES: Record<string, (t: TokenTree) => string> = {
  colour: colourTable,
  type: typeTable,
  layout: layoutTable,
};

/** Replaces each generated block in a profile text. Throws when a marker pair is missing. */
export function fillProfile(text: string, tokens: TokenTree): string {
  let out = text;
  for (const [name, make] of Object.entries(TABLES)) {
    const open = `<!-- generated:${name} -->`;
    const close = `<!-- /generated:${name} -->`;
    const i = out.indexOf(open);
    const j = out.indexOf(close);
    if (i < 0 || j < i) throw new Error(`profile is missing the ${open} ... ${close} block`);
    out = `${out.slice(0, i + open.length)}\n${make(tokens)}\n${out.slice(j)}`;
  }
  return out;
}
