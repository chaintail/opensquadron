/**
 * Glyphs from the reference entry's symbol set, one stroke weight per glyph as drawn there.
 * Decorative by default (aria-hidden); controls carry their own accessible name.
 */
import { createElement as h, type ReactElement } from "react";

type Part = { d: string; fill?: boolean; width?: number };

const G: Record<string, { box: string; parts: Part[] }> = {
  check: { box: "0 0 24 24", parts: [{ d: "M5 12.5 10 17.2 19 7", width: 3 }] },
  x: { box: "0 0 24 24", parts: [{ d: "M6.5 6.5l11 11M17.5 6.5l-11 11", width: 3 }] },
  close: { box: "0 0 24 24", parts: [{ d: "M6.5 6.5l11 11M17.5 6.5l-11 11", width: 1.8 }] },
  bang: { box: "0 0 24 24", parts: [{ d: "M12 5.5v8.5M12 18.2v.3", width: 3.2 }] },
  dash: { box: "0 0 24 24", parts: [{ d: "M7 12h10", width: 3 }] },
  dart: { box: "0 0 16 16", parts: [{ d: "M8 1 14.2 14.6 8 11 1.8 14.6Z", fill: true }] },
  dartOpen: { box: "0 0 16 16", parts: [{ d: "M8 1.8 13.6 14 8 10.9 2.4 14Z", width: 1.5 }] },
  play: { box: "0 0 24 24", parts: [{ d: "M7.5 4.8v14.4L19 12Z", fill: true }] },
  back: { box: "0 0 24 24", parts: [{ d: "M15 5 8 12l7 7", width: 1.8 }] },
  right: { box: "0 0 24 24", parts: [{ d: "M9 5l7 7-7 7", width: 1.8 }] },
  up: { box: "0 0 24 24", parts: [{ d: "M12 19V5.5M6 11.5l6-6 6 6", width: 2.4 }] },
  down: { box: "0 0 24 24", parts: [{ d: "M12 5v13.5M6 12.5l6 6 6-6", width: 2.4 }] },
  copy: { box: "0 0 24 24", parts: [{ d: "M8.5 10.1a1.6 1.6 0 0 1 1.6-1.6h8.3a1.6 1.6 0 0 1 1.6 1.6v8.3a1.6 1.6 0 0 1-1.6 1.6h-8.3a1.6 1.6 0 0 1-1.6-1.6ZM15.5 8.5V5.6A1.6 1.6 0 0 0 13.9 4H5.6A1.6 1.6 0 0 0 4 5.6v8.3a1.6 1.6 0 0 0 1.6 1.6h2.9", width: 1.6 }] },
  clock: { box: "0 0 24 24", parts: [{ d: "M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4ZM12 7.5V12l3 2", width: 1.8 }] },
  spark: { box: "0 0 24 24", parts: [{ d: "M12 3.5 13.9 10.1 20.5 12 13.9 13.9 12 20.5 10.1 13.9 3.5 12 10.1 10.1Z", fill: true }] },
  // Drawn by the screens until now (sign, hedge, send, positions, connect); lifted as drawn there.
  phone: { box: "0 0 24 24", parts: [{ d: "M8 2.5h8a1.5 1.5 0 0 1 1.5 1.5v16a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 20V4A1.5 1.5 0 0 1 8 2.5ZM11 18.5h2", width: 1.6 }] },
  key: { box: "0 0 24 24", parts: [{ d: "M14.5 9.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM13.4 12.4 20 19M17.5 16.5l2-2M15.5 14.5l1.5-1.5", width: 1.6 }] },
  finger: { box: "0 0 24 24", parts: [{ d: "M7 9.5a5 5 0 0 1 10 0v2.5M9.5 20a9 9 0 0 0 .5-3.5V10a2 2 0 0 1 4 0v5M13.5 20.5a14 14 0 0 0 .5-3M17 15a13 13 0 0 1-.6 4.2M5.2 15.5c.2-1 .3-2 .3-3V9.5", width: 1.6 }] },
  plus: { box: "0 0 24 24", parts: [{ d: "M12 5.5v13M5.5 12h13", width: 1.8 }] },
  minus: { box: "0 0 24 24", parts: [{ d: "M5.5 12h13", width: 1.8 }] },
  caret: { box: "0 0 24 24", parts: [{ d: "M6 9.5l6 6 6-6", width: 1.6 }] },
  paste: { box: "0 0 24 24", parts: [{ d: "M9 4.5h6a1 1 0 0 1 1 1V7H8V5.5a1 1 0 0 1 1-1ZM8 5.6H6.6A1.6 1.6 0 0 0 5 7.2v11.2A1.6 1.6 0 0 0 6.6 20h10.8a1.6 1.6 0 0 0 1.6-1.6V7.2a1.6 1.6 0 0 0-1.6-1.6H16", width: 1.6 }] },
  scan: { box: "0 0 24 24", parts: [{ d: "M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M4 12h16", width: 1.6 }] },
  external: { box: "0 0 24 24", parts: [{ d: "M13.5 4.5h6v6M19.5 4.5 11 13M17.5 13.5v4.4a1.6 1.6 0 0 1-1.6 1.6H6.1a1.6 1.6 0 0 1-1.6-1.6V8.1a1.6 1.6 0 0 1 1.6-1.6h4.4", width: 1.6 }] },
  more: { box: "0 0 24 24", parts: [{ d: "M6 12h.01M12 12h.01M18 12h.01", width: 3.2 }] },
  eye: { box: "0 0 24 24", parts: [{ d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z", width: 1.6 }] },
};

/** Every glyph name, in the order the kit page shows them. */
export const GLYPH_NAMES = Object.keys(G) as GlyphName[];

export type GlyphName = keyof typeof G;

export function Glyph({ name, className }: { name: GlyphName; className?: string }): ReactElement {
  const g = G[name] ?? G.dash!;
  return h(
    "svg",
    { className: className ? `os-glyph ${className}` : "os-glyph", viewBox: g.box, "aria-hidden": true, focusable: "false" },
    ...g.parts.map((p, i) =>
      p.fill
        ? h("path", { key: i, d: p.d, fill: "currentColor" })
        : h("path", { key: i, d: p.d, fill: "none", stroke: "currentColor", strokeWidth: p.width ?? 1.6, strokeLinecap: "round", strokeLinejoin: "round" }),
    ),
  );
}
