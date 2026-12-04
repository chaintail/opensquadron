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
};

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
