/**
 * The kit's glyphs: Onyx's 24 px outline set at `stroke.icon` (1.6), lifted from the Onyx entry
 * (docs/design/reference.html, `ICONS`), plus the few the screens drew before it, redrawn on the
 * same grid and stroke. Names the screens already use keep their meaning: `right`, `back` and
 * `caret` are Onyx's chevrons, `external` is its `ext`, `bang` its warning triangle, `finger` its
 * fingerprint, `up` and `down` its change triangles. The kit draws every glyph itself; no token
 * holds them. Decorative by default (aria-hidden); controls carry their own accessible name.
 */
import { createElement as h, type ReactElement } from "react";

/** A filled dot inside an outline icon, as Onyx draws it. */
const dot = (cx: number, cy: number, r: number) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="currentColor" stroke="none"/>`;
const fill = (d: string) => `<path d="${d}" fill="currentColor" stroke="none"/>`;

const G = {
  // ---- Onyx's set ----
  overview: `<circle cx="12" cy="12" r="8.5"/><path d="M12 12l4.2-3.6"/><path d="M12 3.5v1.8M20.5 12h-1.8M3.5 12h1.8M6 6l1.3 1.3M18 6l-1.3 1.3"/>${dot(12, 12, 1.2)}`,
  assets: `<ellipse cx="12" cy="6.5" rx="7" ry="2.8"/><path d="M5 6.5v5c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-5"/><path d="M5 11.5v5c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-5"/>`,
  proposals: `<path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4"/><path d="M9.6 14.2l2 2 3.6-4"/>`,
  apps: `<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="2"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="2"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="2"/><rect x="14" y="14" width="6.5" height="6.5" rx="2"/>`,
  members: `<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5c.4-3 2.6-4.8 5.5-4.8s5.1 1.8 5.5 4.8"/><path d="M15.5 5.6a3.1 3.1 0 010 5.8M17.5 15.2c1.8.5 3 2 3.3 4.3"/>`,
  more: `${dot(5.5, 12, 1.5)}${dot(12, 12, 1.5)}${dot(18.5, 12, 1.5)}`,
  right: `<path d="M9.5 5.5L16 12l-6.5 6.5"/>`,
  caret: `<path d="M5.5 9.5L12 16l6.5-6.5"/>`,
  back: `<path d="M14.5 5.5L8 12l6.5 6.5"/>`,
  updown: `<path d="M8 9.5L12 5.5l4 4M8 14.5l4 4 4-4"/>`,
  check: `<path d="M5 12.6l4.4 4.4L19 7.4"/>`,
  x: `<path d="M6 6l12 12M18 6L6 18"/>`,
  close: `<path d="M6 6l12 12M18 6L6 18"/>`,
  bang: `<path d="M12 4L21.2 20H2.8z"/><path d="M12 10v4.4"/>${dot(12, 17.2, 0.9)}`,
  copy: `<rect x="8.5" y="8.5" width="11" height="11" rx="2.2"/><path d="M15.5 8.5V6.2a2 2 0 00-2-2H6.2a2 2 0 00-2 2v7.3a2 2 0 002 2h2.3"/>`,
  external: `<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5L11 13"/><path d="M17.5 14.5v3.8a1.7 1.7 0 01-1.7 1.7H5.7A1.7 1.7 0 014 18.3V8.2a1.7 1.7 0 011.7-1.7h3.8"/>`,
  finger: `<path d="M6.5 10.2a5.5 5.5 0 0110.9-.3c0 2.2.2 4.2-.6 6.5"/><path d="M9.2 20c.9-1.6 1.3-3.4 1.3-5.4v-3.1a1.6 1.6 0 013.2 0v2.4c0 1.8.3 3.6 1 5"/><path d="M4.6 15.2c.7-1.6.9-3.2.9-5.2a6.5 6.5 0 0111.3-4.4"/><path d="M6.6 19.2c.6-1.3.8-2.5.9-4"/>`,
  clock: `<circle cx="12" cy="12" r="8.5"/><path d="M12 7.2V12l3.2 2"/>`,
  share: `<circle cx="6.5" cy="12" r="2.3"/><circle cx="17.5" cy="6.5" r="2.3"/><circle cx="17.5" cy="17.5" r="2.3"/><path d="M8.6 10.9l6.8-3.3M8.6 13.1l6.8 3.3"/>`,
  risk: `<path d="M12 3.5a8.5 8.5 0 108.5 8.5H12z"/><path d="M15 3.8a8.5 8.5 0 015.2 5.2H15z"/>`,
  hedge: `<path d="M3.5 12.2a8.5 8.5 0 0117 0z"/><path d="M12 12.2V18a2.2 2.2 0 004.4 0"/><path d="M12 3.7V2.8"/>`,
  positions: `<path d="M12 3.5l8.5 4.7-8.5 4.7-8.5-4.7z"/><path d="M3.5 12.4L12 17.1l8.5-4.7"/><path d="M3.5 16.4L12 21l8.5-4.6"/>`,
  health: `<path d="M3 12.5h4l2.2-5.5 4 11 2.3-5.5H21"/>`,
  cube: `<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4.2 7.6L12 12l7.8-4.4M12 12v9"/>`,
  doc: `<path d="M6.5 3.5h8l3.5 3.5v13.5h-11.5z"/><path d="M14.5 3.5v3.5H18M9.3 12h5.4M9.3 15.5h5.4"/>`,
  moon: `<path d="M19.5 14.2A7.8 7.8 0 019.8 4.5a7.8 7.8 0 109.7 9.7z"/>`,
  sun: `<circle cx="12" cy="12" r="3.8"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>`,
  sliders: `<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>`,
  wallet: `<path d="M4.5 8.5a2.5 2.5 0 012.5-2.5h11v4"/><rect x="4.5" y="8" width="15" height="11" rx="2.2"/>${dot(15.8, 13.5, 1.1)}`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  flask: `<path d="M9.5 3.5h5M10.3 3.5v5.7L5.2 17.6a2.2 2.2 0 001.9 3.4h9.8a2.2 2.2 0 001.9-3.4l-5.1-8.4V3.5"/><path d="M7.7 14.5h8.6"/>`,
  // Onyx's change triangles (TRI_UP, TRI_DN), on the 24 px grid.
  up: fill("M12 4l8.8 15.2H3.2z"),
  down: fill("M12 20L3.2 4.8h17.6z"),
  // ---- drawn by the screens before Onyx, on Onyx's grid and stroke ----
  minus: `<path d="M5 12h14"/>`,
  dash: `<path d="M7 12h10"/>`,
  dart: fill("M12 2.4 22 22.8 12 17.4 2 22.8Z"),
  dartOpen: `<path d="M12 2.4 22 22.8 12 17.4 2 22.8Z"/>`,
  play: fill("M7.5 4.8v14.4L19 12Z"),
  spark: fill("M12 3.5 13.9 10.1 20.5 12 13.9 13.9 12 20.5 10.1 13.9 3.5 12 10.1 10.1Z"),
  phone: `<rect x="6.5" y="2.5" width="11" height="19" rx="2"/><path d="M11 18.5h2"/>`,
  key: `<circle cx="8.5" cy="9.5" r="4"/><path d="M11.4 12.4 20 21M17.5 18.5l2-2M15.5 16.5l1.5-1.5"/>`,
  paste: `<path d="M9 4.5h6a1 1 0 011 1V7H8V5.5a1 1 0 011-1z"/><path d="M8 5.6H6.6A1.6 1.6 0 005 7.2v11.2A1.6 1.6 0 006.6 20h10.8a1.6 1.6 0 001.6-1.6V7.2a1.6 1.6 0 00-1.6-1.6H16"/>`,
  scan: `<path d="M4 8.5V6a2 2 0 012-2h2.5M15.5 4H18a2 2 0 012 2v2.5M20 15.5V18a2 2 0 01-2 2h-2.5M8.5 20H6a2 2 0 01-2-2v-2.5M4 12h16"/>`,
  eye: `<path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12z"/><circle cx="12" cy="12" r="2.8"/>`,
} as const;

export type GlyphName = keyof typeof G;

/** Every glyph name, in the order the kit page shows them. */
export const GLYPH_NAMES = Object.keys(G) as GlyphName[];

export function Glyph({ name, className }: { name: GlyphName; className?: string }): ReactElement {
  const body = Object.hasOwn(G, name) ? G[name] : G.dash;
  return h("svg", {
    className: className ? `os-glyph ${className}` : "os-glyph",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: "false",
    dangerouslySetInnerHTML: { __html: body },
  });
}
