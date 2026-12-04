/**
 * Rows of the sign flow, lifted from the S11 bridge (apps/web/src/features/sign/parts.tsx) and the
 * hedge result card, on the reference entry's look: key-value rows, the status block that stands
 * where a hold was, the result head, the signature row, settlement steps, the sending dots and the
 * key line. Items are separated by space, never by a dot; units stay on the line of their number.
 */
import { createElement as h, Fragment, useState, type ReactElement, type ReactNode } from "react";
import { tokens } from "@opensquadron/ui-tokens";
import { shortKey } from "../format/time.ts";
import { Glyph, type GlyphName } from "./glyph.ts";

// ---- key-value rows ----

export interface KvRow {
  label: ReactNode;
  value: ReactNode;
  /** React key; defaults to the label when it is a string. */
  key?: string;
  /** Test id of the value cell. */
  testId?: string;
  /** The value in `color.text.muted`: a value that does not exist yet ("—"). */
  faint?: boolean;
}

/**
 * Label on the leading edge, value on the trailing edge, one row each. Values are tabular and never
 * wrap, so a unit stays on its number's line. Accepts `[label, value]` pairs as the bridges wrote them.
 */
export function KvRows({ rows, testId }: { rows: (KvRow | [string, ReactNode])[]; testId?: string }): ReactElement {
  const list = rows.map((r): KvRow => (Array.isArray(r) ? { label: r[0], value: r[1] } : r));
  return h(
    "dl",
    { className: "os-kv os-t-body", "data-testid": testId },
    ...list.map((r, i) =>
      h(
        Fragment,
        { key: r.key ?? (typeof r.label === "string" ? r.label : String(i)) },
        h("dt", null, r.label),
        h("dd", { className: r.faint ? "os-faint" : undefined, "data-testid": r.testId }, r.value),
      ),
    ),
  );
}

// ---- status block ----

export type StatusTone = "plain" | "stop";

/**
 * The block that stands where the hold was: the wallet is open, the proposal is sending, a time
 * lock runs, or why nothing can be signed. Control height, `color.surface.sunken`, one line; `wrap`
 * lets a longer reason take two lines with padding above and below. `lead` goes before the words in
 * place of a glyph: the sending dots.
 */
export function StatusBlock({ glyph, lead, tone = "plain", wrap, children, testId }: { glyph?: GlyphName; lead?: ReactNode; tone?: StatusTone; wrap?: boolean; children?: ReactNode; testId?: string }): ReactElement {
  const cls = ["os-block", tone === "plain" && "os-block--plain", wrap && "os-block--wrap"].filter(Boolean).join(" ");
  return h("div", { className: cls, role: "status", "data-testid": testId }, glyph ? h(Glyph, { name: glyph }) : null, lead ?? null, h("span", null, children));
}

// ---- result head ----

/** A filled disc with a check or a cross, the result word in `type.figure`, and a line under it. Fades in. */
export function ResultHead({ tone, word, children, testId }: { tone: "pass" | "stop"; word: string; children?: ReactNode; testId?: string }): ReactElement {
  return h(
    "div",
    { className: tone === "stop" ? "os-res os-res--stop" : "os-res", "data-testid": testId, "data-tone": tone },
    h("span", { className: "os-res__icon", "aria-hidden": true }, h(Glyph, { name: tone === "stop" ? "x" : "check" })),
    h("div", { className: "os-res__text" }, h("p", { className: "os-res__word os-t-figure" }, word), children),
  );
}

// ---- signature row ----

export interface SignatureRowProps {
  signature: string;
  /** Explorer page of the signature. */
  explorer: string;
  testId?: string;
  copyTestId?: string;
  explorerTestId?: string;
}

/** The short signature in mono, then "Copy" and "Explorer", each with a 44 px hit area. */
export function SignatureRow({ signature, explorer, testId, copyTestId, explorerTestId }: SignatureRowProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    };
    if (typeof navigator !== "undefined" && navigator.clipboard) navigator.clipboard.writeText(signature).then(done, () => undefined);
  };
  return h(
    "div",
    { className: "os-sig", "data-testid": testId },
    h("span", { className: "os-sig__text", title: signature }, shortKey(signature)),
    h("button", { type: "button", className: copied ? "os-link os-t-label is-copied" : "os-link os-t-label", onClick: copy, "aria-label": "Copy signature", "data-testid": copyTestId }, copied ? h(Glyph, { name: "check" }) : null, "Copy"),
    h("a", { className: "os-link os-t-label", href: explorer, target: "_blank", rel: "noreferrer", "data-testid": explorerTestId }, "Explorer", h(Glyph, { name: "external" })),
  );
}

// ---- key line ----

/** "Signs with Solflare, key 5Fq2…Wd8K", centred under the hold, with the signing device's glyph. */
export function KeyLine({ wallet, keyText, device = "key", testId }: { wallet: string; keyText: string; device?: "key" | "phone"; testId?: string }): ReactElement {
  return h("div", { className: "os-keyline os-t-mono-small", "data-testid": testId }, h(Glyph, { name: device }), h("span", null, `Signs with ${wallet}, key ${shortKey(keyText)}`));
}

// ---- settlement steps ----

export type StepState = "done" | "now" | "todo" | "stop";

/** One settlement step: a mark, the step word, an end value (an age, a slot) and an optional detail line. */
export function Step({ state, word, end, detail, testId }: { state: StepState; word: string; end?: ReactNode; detail?: ReactNode; testId?: string }): ReactElement {
  return h(
    "div",
    { className: `os-step os-step--${state}`, role: "listitem", "data-testid": testId, "data-state": state, "aria-current": state === "now" ? "step" : undefined },
    h("span", { className: "os-step__mark", "aria-hidden": true }, state === "done" ? h(Glyph, { name: "check" }) : state === "stop" ? h(Glyph, { name: "x" }) : null),
    h("span", { className: "os-step__word os-t-label" }, word),
    h("span", { className: "os-step__end os-t-mono-small" }, end),
    detail ? h("span", { className: "os-step__detail os-t-mono-small" }, detail) : null,
  );
}

export function Steps({ children, label, testId }: { children?: ReactNode; label?: string; testId?: string }): ReactElement {
  return h("div", { className: "os-steps", role: "list", "aria-label": label, "data-testid": testId }, children);
}

// ---- sending dots ----

/** One pulse cycle: four `motion.normalMs` steps (1000 ms), the dots one step apart. */
export const DOTS_CYCLE_MS = tokens.motion.normalMs * 4;

/**
 * The negative delay that puts a set of dots created at `now` on the shared clock, so every set on
 * screen pulses in phase whenever it appeared.
 */
export function dotsEpoch(now: number, cycle = DOTS_CYCLE_MS): number {
  const into = ((now % cycle) + cycle) % cycle;
  return into === 0 ? 0 : -into;
}

/** Three dots in `color.you.base` that pulse one after another; still under reduced motion. */
export function SendingDots({ testId }: { testId?: string }): ReactElement {
  const [epoch] = useState(() => dotsEpoch(Date.now()));
  return h(
    "span",
    { className: "os-dots", "aria-hidden": true, "data-testid": testId, style: { ["--os-epoch" as string]: `${epoch}ms` } },
    ...[0, 1, 2].map((k) => h("i", { key: k, style: { ["--os-k" as string]: k } })),
  );
}
