/**
 * The flight strip (a proposal row) and the formation glyph, lifted from the reference entry.
 * Row 1 items are separated by space, never by a dot. Finished strips lose their fill and shadow.
 */
import { createElement as h, type ReactElement, type ReactNode } from "react";
import { formation, type FormationInput } from "../logic.ts";
import { keepUnits } from "../format/number.ts";
import { Glyph } from "./glyph.ts";

const DART = "M6 .8 11.6 13.6 6 10.4 .4 13.6Z";
const CELL = 12;
const GAP = 4;
const GATE_GAP = 7;

export interface FormationProps extends FormationInput {
  /** Index of a dart that just filled; it rises 8 px and fades in. */
  freshIndex?: number;
  large?: boolean;
  testId?: string;
}

/** One dart per voter, a gate line after the threshold-th dart, and the count beside it. */
export function Formation({ freshIndex, large, testId, ...input }: FormationProps): ReactElement {
  const m = formation(input);
  const parts: ReactElement[] = [];
  let x = 0;
  m.darts.forEach((state, i) => {
    if (i === m.gateAfter && i < m.darts.length) {
      const gx = x + GATE_GAP / 2 - 2;
      parts.push(h("line", { key: "gate", className: "os-form__gate", x1: gx, y1: -1.5, x2: gx, y2: 15.5 }));
      x += GATE_GAP;
    }
    const cls = `os-dart--${state}${i === freshIndex && state === "approved" ? " os-dart--new" : ""}`;
    // The group places the dart; the path alone animates, so the two transforms never fight.
    parts.push(h("g", { key: i, transform: `translate(${x} 0)` }, h("path", { className: cls, d: DART })));
    x += CELL + GAP;
  });
  if (m.gateAfter === m.darts.length && m.darts.length > 0) {
    // Every voter is needed: the gate closes the row.
    const gx = x - GAP + GATE_GAP / 2;
    parts.push(h("line", { key: "gate", className: "os-form__gate", x1: gx, y1: -1.5, x2: gx, y2: 15.5 }));
    x += GATE_GAP / 2 + 1;
  }
  const w = Math.max(0, x - GAP);
  const scale = large ? 26 / 15 : 1;
  return h(
    "span",
    { className: m.met ? "os-form is-met" : "os-form", "data-testid": testId, role: "img", "aria-label": m.accessible },
    h("svg", { viewBox: `-1 -2 ${w + 2} 18`, width: Math.round((w + 2) * scale), height: large ? 26 : 15, "aria-hidden": true }, ...parts),
    h("span", { className: "os-form__cnt", "aria-hidden": true }, h("b", null, m.count.strong), m.count.rest),
  );
}

export type StripState = "you" | "flagged" | "ready" | "waiting" | "executed" | "rejected";

export interface FlightStripProps {
  state: StripState;
  /** "#3". */
  index: string;
  /** "Hedge", "Send", "Settings change". */
  kind: string;
  /** "Vault 0". */
  vault?: string;
  /** The proposer when it is an agent key. */
  agent?: string;
  /** "4 min". */
  age?: string;
  /** From the wording table; at most 2 lines. */
  title: string;
  amount?: ReactNode;
  /** At most 3 check chips. */
  checks?: ReactNode[];
  /** Formation, countdown chip or final status. */
  end?: ReactNode;
  href?: string;
  onSelect?: () => void;
  /** The strip whose detail is open beside the list: ink outline and lift, `aria-current`. */
  selected?: boolean;
  testId?: string;
  /** Test ids for the strip's own parts, for screens whose spec names them. */
  slotTestIds?: StripSlotTestIds;
}

export interface StripSlotTestIds {
  index?: string;
  title?: string;
  age?: string;
  amount?: string;
  checks?: string;
  end?: string;
}

export function FlightStrip({ state, index, kind, vault, agent, age, title, amount, checks, end, href, onSelect, selected, testId, slotTestIds: t = {} }: FlightStripProps): ReactElement {
  const body = h(
    "span",
    { className: "os-strip__body", style: { display: "block" } },
    h(
      "span",
      { className: "os-strip__top" },
      h("span", { className: "os-strip__idx", "data-testid": t.index }, index),
      h("span", { className: "os-t-placard" }, kind),
      vault ? h("span", { className: "os-t-placard" }, vault) : null,
      agent ? h("span", { className: "os-strip__by" }, h(Glyph, { name: "dartOpen" }), agent) : null,
      age ? h("time", { className: "os-strip__age", "data-testid": t.age }, age) : null,
    ),
    h("span", { className: "os-strip__title", style: { display: "-webkit-box" }, "data-testid": t.title }, keepUnits(title)),
    amount || (checks && checks.length) || end
      ? h(
          "span",
          { className: "os-strip__foot" },
          amount ? h("span", { className: "os-strip__amt", "data-testid": t.amount }, amount) : null,
          h("span", { className: "os-strip__chks", "data-testid": t.checks }, ...(checks ?? []).slice(0, 3)),
          end ? h("span", { className: "os-strip__end", "data-testid": t.end }, end) : null,
        )
      : null,
  );
  const cls = selected ? `os-strip os-strip--${state} is-selected` : `os-strip os-strip--${state}`;
  const current = selected ? "true" : undefined;
  const kids = [h("span", { key: "e", className: "os-strip__edge", "aria-hidden": true }), h("span", { key: "b", style: { minWidth: 0 } }, body)];
  if (href) return h("a", { className: cls, href, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
  if (onSelect) return h("button", { type: "button", className: cls, onClick: onSelect, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
  return h("article", { className: cls, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
}
