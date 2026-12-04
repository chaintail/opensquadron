import { h } from "./vnode.ts";
import type { VNode } from "./vnode.ts";

/**
 * The glyph set of `docs/design/screens/cut23/README.md`: ✓ ! × → ↑ ↓ ↗ and the dart outline, each with its
 * accessible name. Paths are those of the kit's glyph table (`packages/ui-web/src/components/glyph.ts`);
 * the kit builds them as React elements, which a card cannot carry. Change request to D-03: export the
 * path table without React.
 */
type Part = { d: string; fill?: boolean; width?: number };

const SET: Record<string, { name: string; box: string; parts: Part[] }> = {
  check: { name: "Passed", box: "0 0 24 24", parts: [{ d: "M5 12.5 10 17.2 19 7", width: 3 }] },
  bang: { name: "Review", box: "0 0 24 24", parts: [{ d: "M12 5.5v8.5M12 18.2v.3", width: 3.2 }] },
  x: { name: "Stop", box: "0 0 24 24", parts: [{ d: "M6.5 6.5l11 11M17.5 6.5l-11 11", width: 3 }] },
  right: { name: "to", box: "0 0 24 24", parts: [{ d: "M9 5l7 7-7 7", width: 1.8 }] },
  up: { name: "above", box: "0 0 24 24", parts: [{ d: "M12 19V5.5M6 11.5l6-6 6 6", width: 2.4 }] },
  down: { name: "below", box: "0 0 24 24", parts: [{ d: "M12 5v13.5M6 12.5l6 6 6-6", width: 2.4 }] },
  out: { name: "Opens in a new tab", box: "0 0 24 24", parts: [{ d: "M13.5 4.5h6v6M19.5 4.5 11 13M17.5 13.5v4.4a1.6 1.6 0 0 1-1.6 1.6H6.1a1.6 1.6 0 0 1-1.6-1.6V8.1a1.6 1.6 0 0 1 1.6-1.6h4.4", width: 1.6 }] },
  dartO: { name: "Agent", box: "0 0 16 16", parts: [{ d: "M8 1.8 13.6 14 8 10.9 2.4 14Z", width: 1.5 }] },
};

export type GlyphId = keyof typeof SET;

/**
 * An inline glyph in `currentColor`. With `named` the accessible name is set and the glyph is announced;
 * otherwise it is decorative because the words beside it say the same.
 */
export function glyph(id: GlyphId, named = false): VNode {
  const g = SET[id]!;
  return h(
    "svg:svg",
    { class: `glyph glyph-${id}`, viewBox: g.box, focusable: "false", ...(named ? { role: "img", "aria-label": g.name } : { "aria-hidden": "true" }) },
    ...g.parts.map((p) =>
      p.fill
        ? h("svg:path", { d: p.d, fill: "currentColor" })
        : h("svg:path", { d: p.d, fill: "none", stroke: "currentColor", "stroke-width": String(p.width ?? 1.6), "stroke-linecap": "round", "stroke-linejoin": "round" }),
    ),
  );
}

/** The glyph for a verdict: ✓ pass, ! review, × stop. */
export function verdictGlyph(v: "pass" | "review" | "stop", named = false): VNode {
  return glyph(v === "pass" ? "check" : v === "review" ? "bang" : "x", named);
}
