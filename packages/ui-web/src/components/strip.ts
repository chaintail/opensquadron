/**
 * A proposal row (Onyx `.prow`) and the approvals it carries (Onyx `.pipwrap`, `.quorum`).
 *
 * The row is a card: a 40 px tile with the kind's icon (hatched when an agent proposed it), the
 * title in 600 16 px on at most two lines, the amount at the end, a 13 px meta line whose parts sit
 * 12 px apart (never a separator dot), then the approvals and tags. The row whose detail is open
 * beside the list takes the accent wash. Finished rows carry their status tag.
 */
import { createElement as h, type ReactElement, type ReactNode } from "react";
import { tokens } from "@opensquadron/ui-tokens";
import { formation, type FormationInput } from "../logic.ts";
import { keepUnits } from "../format/number.ts";
import { Glyph, type GlyphName } from "./glyph.ts";
import { Arrows, type ArrowState } from "./brand.ts";

export interface FormationProps extends FormationInput {
  /** Index of a pip that just filled; it stamps in. */
  freshIndex?: number;
  /** Pips at twice the size, for a figure beside a heading. */
  large?: boolean;
  testId?: string;
}

/** One pip per voter (`signer.dart`), the accent once signed, then "1 of 2". */
export function Formation({ freshIndex, large, testId, ...input }: FormationProps): ReactElement {
  const m = formation(input);
  const pips = m.darts.map((state, i) =>
    h(
      "svg",
      { key: i, className: `os-pip os-pip--${state}${i === freshIndex && state === "approved" ? " os-pip--new" : ""}`, viewBox: "0 0 12 13", "aria-hidden": true, focusable: "false" },
      h("path", { d: tokens.signer.dart }),
    ),
  );
  return h(
    "span",
    { className: ["os-form", m.met && "is-met", large && "os-form--large"].filter(Boolean).join(" "), "data-testid": testId, role: "img", "aria-label": m.accessible },
    h("span", { className: "os-pips", "aria-hidden": true }, ...pips),
    h("span", { className: "os-form__cnt", "aria-hidden": true }, h("b", null, m.count.strong), m.count.rest),
  );
}

/** Onyx's quorum: the formation at 64 px, the count, and how many approvals remain. */
export function Quorum({ voters, threshold, approved, testId }: { voters: number; threshold: number; approved: number; testId?: string }): ReactElement {
  const n = Math.max(1, voters);
  const states: ArrowState[] = Array.from({ length: n }, (_, i) => (i < approved ? "on" : "off"));
  const left = Math.max(0, threshold - approved);
  const note = left === 0 ? "Approved" : `Needs ${left} more approval${left === 1 ? "" : "s"}`;
  return h(
    "div",
    { className: "os-quorum", "data-testid": testId },
    h(Arrows, { n, size: 64, states }),
    h("div", null, h("div", { className: "os-quorum__q" }, `${approved} of ${threshold}`), h("div", { className: "os-quorum__d" }, note)),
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
  /** At most 3 checks, drawn as tags. */
  checks?: ReactNode[];
  /** Approvals, countdown chip or final status. */
  end?: ReactNode;
  href?: string;
  onSelect?: () => void;
  /** The row whose detail is open beside the list: the accent wash and `aria-current`. */
  selected?: boolean;
  testId?: string;
  /** Test ids for the row's own parts, for screens whose spec names them. */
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

/** The kind's icon on the row tile, from Onyx's set. */
function kindGlyph(kind: string): GlyphName {
  const k = kind.toLowerCase();
  if (k.includes("hedge") || k.includes("open") || k.includes("short")) return "hedge";
  if (k.includes("close") || k.includes("position") || k.includes("perp")) return "positions";
  if (k.includes("send") || k.includes("transfer") || k.includes("pay")) return "wallet";
  if (k.includes("swap") || k.includes("token") || k.includes("asset")) return "assets";
  if (k.includes("member") || k.includes("setting") || k.includes("config") || k.includes("threshold")) return "members";
  if (k.includes("policy") || k.includes("limit")) return "sliders";
  return "doc";
}

export function FlightStrip({ state, index, kind, vault, agent, age, title, amount, checks, end, href, onSelect, selected, testId, slotTestIds: t = {} }: FlightStripProps): ReactElement {
  const kids = [
    h("span", { key: "ik", className: "os-strip__ik", "aria-hidden": true }, h(Glyph, { name: kindGlyph(kind) })),
    h("span", { key: "ti", className: "os-strip__title", "data-testid": t.title }, keepUnits(title)),
    amount ? h("span", { key: "am", className: "os-strip__amt", "data-testid": t.amount }, amount) : h("span", { key: "am" }),
    h(
      "span",
      { key: "me", className: "os-strip__me" },
      h("span", { className: "os-strip__idx", "data-testid": t.index }, index),
      h("span", null, kind),
      vault ? h("span", null, vault) : null,
      agent ? h("span", { className: "os-strip__by" }, agent) : null,
      age ? h("time", { className: "os-strip__age", "data-testid": t.age }, age) : null,
    ),
    end || (checks && checks.length)
      ? h(
          "span",
          { key: "tg", className: "os-strip__tg" },
          end ? h("span", { className: "os-strip__end", "data-testid": t.end }, end) : null,
          h("span", { className: "os-strip__chks", "data-testid": t.checks }, ...(checks ?? []).slice(0, 3)),
        )
      : null,
  ];
  const cls = ["os-strip", `os-strip--${state}`, agent && "os-strip--agent", selected && "is-selected"].filter(Boolean).join(" ");
  const current = selected ? "true" : undefined;
  if (href) return h("a", { className: cls, href, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
  if (onSelect) return h("button", { type: "button", className: cls, onClick: onSelect, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
  return h("article", { className: cls, "aria-current": current, "data-testid": testId, "data-state": state }, ...kids);
}
