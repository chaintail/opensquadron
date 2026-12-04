/**
 * The tables of docs/design/profile/DESIGN-PROFILE.md that carry numbers: colour roles with their
 * measured contrast, type roles, and layout. They are generated from tokens.json and written
 * between `<!-- generated:<name> -->` markers, so the profile cannot drift from the tokens.
 */
import { at, contrast, isColour, kebab, leaves, num, typeRoles, type TokenTree } from "../model.ts";

export type Need = "text" | "graphic" | "structure";

export interface Pairing {
  readonly role: string;
  readonly need: Need;
  readonly against: readonly string[];
}

const PAGE = ["color.surface.base", "color.surface.raised", "color.surface.secondary", "color.surface.sunken", "color.surface.inset"];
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

/**
 * Where each colour role is drawn, and what it must reach there. Text needs 4.5:1 (plan section 2,
 * rule 3); icons, control edges and the focus ring need 3:1; rules and ticks are structure and are
 * reported without a minimum.
 */
export const PAIRINGS: readonly Pairing[] = [
  { role: "color.text.primary", need: "text", against: [...PAGE, "color.surface.overlay", ...WASHES] },
  { role: "color.text.secondary", need: "text", against: [...PAGE, "color.surface.overlay", ...WASHES] },
  { role: "color.text.muted", need: "text", against: [...PAGE, "color.surface.overlay"] },
  {
    role: "color.text.inverse",
    need: "text",
    against: ["color.text.primary", "color.you.base", "color.machine.base", "color.cleared.base", "color.verdict.pass", "color.stop.base"],
  },
  { role: "color.you.text", need: "text", against: [...PAGE, "color.you.surface", "color.you.wash"] },
  { role: "color.you.strong", need: "text", against: [...PAGE, "color.you.surface", "color.you.wash"] },
  { role: "color.machine.text", need: "text", against: [...PAGE, "color.machine.surface", "color.machine.wash"] },
  { role: "color.machine.strong", need: "text", against: [...PAGE, "color.machine.surface", "color.machine.wash"] },
  { role: "color.cleared.text", need: "text", against: [...PAGE, "color.cleared.surface"] },
  { role: "color.caution.text", need: "text", against: [...PAGE, "color.caution.surface"] },
  { role: "color.stop.text", need: "text", against: [...PAGE, "color.stop.surface"] },
  // The entry's green, unadjusted: words in it sit on the page, a sheet or its own wash; on the rail,
  // a neutral block or a well it is a mark only, and green words there use cleared.text.
  {
    role: "color.verdict.pass",
    need: "text",
    against: ["color.surface.base", "color.surface.raised", "color.surface.overlay", "color.verdict.passWash"],
  },
  { role: "color.verdict.pass", need: "graphic", against: ["color.surface.secondary", "color.surface.sunken", "color.surface.inset"] },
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
  { role: "color.cleared.base", need: "graphic", against: PAGE },
  { role: "color.caution.base", need: "graphic", against: PAGE },
  { role: "color.stop.base", need: "graphic", against: PAGE },
  { role: "color.signer.signed", need: "graphic", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.signer.yourSlot", need: "graphic", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.signer.rejected", need: "graphic", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.signer.cleared", need: "graphic", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.signer.gate", need: "graphic", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.brand.mark", need: "graphic", against: ["color.brand.tile"] },
  { role: "color.signer.open", need: "structure", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.line.subtle", need: "structure", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.line.strong", need: "structure", against: ["color.surface.base", "color.surface.raised"] },
  { role: "color.line.tick", need: "structure", against: ["color.surface.base", "color.surface.raised"] },
];

export const MINIMUM: Record<Need, number> = { text: 4.5, graphic: 3, structure: 0 };

function colourAt(tokens: TokenTree, role: string): string {
  const v = at(tokens, role.split("."));
  if (!isColour(v)) throw new Error(`${role} is not a colour`);
  return v;
}

export interface Measured {
  readonly role: string;
  readonly need: Need;
  readonly value: string;
  readonly ratios: readonly { readonly against: string; readonly ratio: number }[];
  readonly lowest: number;
  readonly pass: boolean;
}

export function measure(tokens: TokenTree): Measured[] {
  return PAIRINGS.map((p) => {
    const value = colourAt(tokens, p.role);
    const ratios = p.against.map((against) => ({ against, ratio: contrast(value, colourAt(tokens, against)) }));
    const lowest = Math.min(...ratios.map((r) => r.ratio));
    return { role: p.role, need: p.need, value, ratios, lowest, pass: lowest >= MINIMUM[p.need] };
  });
}

/** Two decimals, rounded down, so a printed ratio never claims more than was measured. */
function ratio(n: number): string {
  return (Math.floor(n * 100) / 100).toFixed(2);
}

function short(role: string): string {
  return role.replace(/^color\./, "");
}

export function colourTable(tokens: TokenTree): string {
  const rows = measure(tokens).map((m) => {
    const needs = m.need === "text" ? "4.5 (text)" : m.need === "graphic" ? "3 (graphic)" : "none (structure)";
    const against = m.ratios.map((r) => `${short(r.against)} ${ratio(r.ratio)}`).join(", ");
    const result = m.need === "structure" ? "reported" : m.pass ? "pass" : "FAIL";
    return `| \`${short(m.role)}\` | \`${m.value}\` | ${needs} | ${ratio(m.lowest)} | ${result} | ${against} |`;
  });
  return ["| Role | Value | Needs | Lowest | Result | Measured against |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}

export const TYPE_USE: Record<string, string> = {
  display: "The one number a screen answers: total holdings",
  metric: "Figures in a metric strip (hedge coverage, exposure)",
  title: "Page and proposal title in screen specs; the values of pageTitle",
  pageTitle: "Screen title",
  detailTitle: "Proposal title on the detail screen",
  figure: "A key figure beside a chart or tape (price deviation)",
  value: "Vault and card totals",
  heading: "Card and plan headings",
  squadName: "Squadron name in the app bar",
  rowTitle: "Flight-strip title",
  label: "Row, check and member names",
  body: "Running text and table values",
  bodySmall: "Explanations under a row, callouts, key-value lists",
  caption: "Secondary line under a name or value",
  button: "Button labels",
  buttonSmall: "Small button labels",
  placard: "Section placards and eyebrows",
  tabLabel: "Phone tab bar labels",
  tableHead: "Table column heads",
  tag: "Fixed tags (On-chain, Policy, Simulated as vault)",
  wordmark: "Wordmark, heavy half (SQUADRON)",
  wordmarkLight: "Wordmark, light half (OPEN)",
  callsign: "Proposal number on a flight strip",
  mono: "Addresses, signatures, program ids, raw amounts, slots in screen specs; the values of identifier",
  identifier: "Addresses, program ids, signatures, with copy",
  monoData: "Exact amounts and facts in venue and position rows",
  monoField: "Decoded instruction fields",
  monoSmall: "Times, check chips, signer states, network line",
  monoMicro: "Chart axes, tape scales, section numbers",
  raw: "Raw instruction data in hex",
  badge: "Count badges",
};

export function typeTable(tokens: TokenTree): string {
  const rows = typeRoles(tokens).map(([name, r]) => {
    const sizes = [`${num(r.size)}`, r.sizeDesktop === undefined ? "" : `desktop ${num(r.sizeDesktop)}`, r.sizeNarrow === undefined ? "" : `narrow ${num(r.sizeNarrow)}`]
      .filter((s) => s !== "")
      .join(", ");
    const family = r.family === "sans" ? "Archivo" : "Martian Mono";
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
