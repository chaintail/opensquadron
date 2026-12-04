/**
 * The numeric targets of the card files (`docs/design/screens/cut23/C1` to `C4`, "Numeric targets"), as data, and
 * the judge that holds a measurement to them. Heights and edges carry the tolerance the files give.
 */
import type { RenderSpec } from "./states.ts";

export interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}
export interface Verdict {
  what: string;
  got: string;
  want: string;
  pass: boolean;
}
interface Measured {
  card: { width: number; height: number };
  rects: Record<string, Rect>;
  lineHeights: Record<string, number>;
  columns: number;
}

type W = 360 | 560 | 760;
const by = (a: number, b: number, c: number): Record<W, number> => ({ 360: a, 560: b, 760: c });

export interface CardTargets {
  /** Card height at most, with its tolerance. */
  height: Record<W, number>;
  heightTol: number;
  /** The element whose top edge is held, and the most it may be from the card top. */
  edge: { id: string; max: number; tol: number };
  columns: Record<W, number>;
  /** Title line limit per width, where the card file gives one. */
  titleLines?: Record<W, number>;
}

export const TARGETS: Record<"C1" | "C2" | "C3" | "C4", CardTargets> = {
  C1: { height: by(420, 320, 300), heightTol: 8, edge: { id: "c1-nav", max: 56, tol: 2 }, columns: by(1, 2, 2) },
  C2: { height: by(460, 400, 320), heightTol: 8, edge: { id: "c2-title", max: 64, tol: 2 }, columns: by(1, 1, 2), titleLines: by(3, 2, 2) },
  C3: { height: by(560, 480, 360), heightTol: 8, edge: { id: "c3-summary", max: 56, tol: 2 }, columns: by(1, 1, 2) },
  C4: { height: by(520, 440, 380), heightTol: 8, edge: { id: "c4-title", max: 64, tol: 2 }, columns: by(1, 1, 1), titleLines: by(3, 2, 2) },
};

/** Height targets hold for the default state of each card; the others are held to the same limit when they are on the card file's list. */
const HEIGHT_STATES = /-default$|-review$|-stop$/;

export function judge(spec: RenderSpec, m: Measured, targets: typeof TARGETS): Verdict[] {
  const card = spec.name.slice(0, 2) as keyof typeof TARGETS;
  const t = targets[card];
  const w = spec.width as W;
  const out: Verdict[] = [];
  if (HEIGHT_STATES.test(spec.name) && spec.theme === "day") {
    out.push({ what: "card height", got: `${Math.round(m.card.height)} px`, want: `at most ${t.height[w]} px (tolerance ${t.heightTol})`, pass: m.card.height <= t.height[w] + t.heightTol });
  }
  const edge = m.rects[t.edge.id];
  if (edge) out.push({ what: `${t.edge.id} top`, got: `${Math.round(edge.top)} px`, want: `at most ${t.edge.max} px (tolerance ${t.edge.tol})`, pass: edge.top <= t.edge.max + t.edge.tol });
  else out.push({ what: `${t.edge.id} present`, got: "missing", want: "present", pass: false });
  if (card !== "C4" && (spec.name.endsWith("-default") || spec.name.endsWith("-stop"))) out.push({ what: "columns", got: String(m.columns), want: String(t.columns[w]), pass: m.columns === t.columns[w] });
  if (t.titleLines) {
    const id = card === "C2" ? "c2-title" : "c4-title";
    const r = m.rects[id];
    const lh = m.lineHeights[id];
    if (r && lh) {
      const lines = Math.round(r.height / lh);
      out.push({ what: "title lines", got: String(lines), want: `at most ${t.titleLines[w]}`, pass: lines <= t.titleLines[w] });
    }
  }
  if (card === "C4" && m.rects["c4-hold"]) {
    const hold = m.rects["c4-hold"];
    const inner = m.card.width - 2 * 17;
    out.push({ what: "hold height", got: `${Math.round(hold.height)} px`, want: "52 px (layout.controlHeight)", pass: Math.abs(hold.height - 52) <= 2 });
    out.push(w === 360 ? { what: "hold width", got: `${Math.round(hold.width)} px`, want: `full width ${Math.round(inner)} px`, pass: Math.abs(hold.width - inner) <= 2 } : { what: "hold width", got: `${Math.round(hold.width)} px`, want: "320 px", pass: Math.abs(hold.width - 320) <= 2 });
  }
  return out;
}
