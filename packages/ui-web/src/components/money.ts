/**
 * Money, live values and keys. Values arrive as exact strings; formatting is in ../format.
 * A changed value never moves: its digits take the up or down colour with a soft wash that fades
 * over `motion.highlightMs`, readable throughout. Nothing tints on first render.
 */
import { createElement as h, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { Address, Exact } from "@opensquadron/contracts";
import { compareExact, usd, usdParts, type Rounding, type SignStyle } from "../format/number.ts";
import { shortKey } from "../format/time.ts";
import { Glyph } from "./glyph.ts";

/** "$319.53"; a signed change takes the up colour when positive, ink when negative (the sign says it). */
export function Money({ value, rounding, sign = "negative", signed, testId }: { value: Exact; rounding: Rounding; sign?: SignStyle; signed?: boolean; testId?: string }): ReactElement {
  const dir = signed ? compareExact(value, "0") : 0;
  const cls = dir > 0 ? "os-money os-money--up" : dir < 0 ? "os-money os-money--down" : "os-money";
  return h("span", { className: cls, "data-testid": testId }, usd(value, rounding, signed ? "always" : sign));
}

/** The one hero figure: "$" and cents in the muted colour, cents at half size. */
export function MoneyDisplay({ value, rounding, testId }: { value: Exact; rounding: Rounding; testId?: string }): ReactElement {
  const p = usdParts(value, rounding);
  return h(
    "p",
    { className: "os-display os-t-display", "data-testid": testId, "aria-label": usd(value, rounding) },
    p.sign ? h("span", { "aria-hidden": true }, p.sign) : null,
    h("span", { className: "os-display__cur", "aria-hidden": true }, p.symbol),
    h("span", { "aria-hidden": true }, p.whole),
    h("span", { className: "os-display__cents", "aria-hidden": true }, p.cents),
  );
}

/**
 * Wraps a formatted value that updates in place. `value` is the exact figure behind it, compared
 * to the previous one to pick the tint.
 */
export function LiveValue({ value, children, testId }: { value: Exact; children?: string; testId?: string }): ReactElement {
  const prev = useRef(value);
  const [tint, setTint] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    const c = compareExact(value, prev.current);
    prev.current = value;
    if (c !== 0) setTint((t) => ({ dir: c > 0 ? "up" : "down", n: (t?.n ?? 0) + 1 }));
  }, [value]);
  return h(
    "span",
    { key: tint?.n ?? 0, className: tint ? `os-live os-live--${tint.dir}` : "os-live", "data-testid": testId, "data-numeric": "" },
    children,
  );
}

/**
 * A key or signature in mono, short "5Fq2…Wd8K" by default or full and wrapping anywhere, with a
 * copy button. The copy button names its action; on copy its glyph turns to a check for 1.2 s.
 */
export function KeyText({ value, full, testId }: { value: Address; full?: boolean; testId?: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    const c = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!c) return;
    c.writeText(value).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return h(
    "span",
    { className: full ? "os-key os-key--full" : "os-key", "data-testid": testId },
    h("span", { className: "os-key__text", title: full ? undefined : value }, full ? value : shortKey(value)),
    h(
      "button",
      { type: "button", className: copied ? "os-copy is-copied" : "os-copy", onClick: copy, "aria-label": copied ? "Copied" : "Copy" },
      h(Glyph, { name: copied ? "check" : "copy" }),
    ),
  );
}

/**
 * A change with its triangle cue (Onyx `.chg`): up in the cleared hue, down in the stop hue, the
 * period after it in `text.secondary` ("today"). `value` is the exact change that picks the cue.
 */
export function Change({ value, children, period, testId }: { value: Exact; children?: ReactNode; period?: string; testId?: string }): ReactElement {
  const dir = compareExact(value, "0");
  const cls = dir > 0 ? "os-chg os-chg--up" : dir < 0 ? "os-chg os-chg--down" : "os-chg";
  return h(
    "span",
    { className: cls, "data-testid": testId, "data-numeric": "" },
    dir === 0 ? null : h(Glyph, { name: dir > 0 ? "up" : "down" }),
    children,
    period ? h("span", { className: "os-chg__sub" }, period) : null,
  );
}
