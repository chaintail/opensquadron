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
import { Loader, LOADER_CYCLE_MS, loaderEpoch } from "./brand.ts";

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

/**
 * "Signs with Solflare, key 5Fq2…Wd8K" under the hold (Onyx `.signl`): 13 px in `text.secondary`
 * with the signing device's glyph (the wallet on a desktop key, the fingerprint on a phone's
 * secure element), the key in mono.
 */
export function KeyLine({ wallet, keyText, device = "key", testId }: { wallet: string; keyText: string; device?: "key" | "phone"; testId?: string }): ReactElement {
  return h(
    "div",
    { className: "os-keyline", "data-testid": testId },
    h(Glyph, { name: device === "phone" ? "finger" : "wallet" }),
    h("span", null, `Signs with ${wallet}, key `, h("span", { className: "os-key__text" }, shortKey(keyText))),
  );
}

// ---- settlement steps ----

export type StepState = "done" | "now" | "todo" | "stop";

/**
 * One step (Onyx `.step`): a 28 px disc with the step's number, Topaz's darts while it runs, a check
 * when done or a cross when it failed; the step word, an end value (a time, a countdown) and an
 * optional line under it for the transaction key or the fill.
 */
export function Step({ state, word, end, detail, n, testId }: { state: StepState; word: string; end?: ReactNode; detail?: ReactNode; n?: number; testId?: string }): ReactElement {
  const mark = state === "done" ? h(Glyph, { name: "check" }) : state === "stop" ? h(Glyph, { name: "x" }) : state === "now" ? h(Loader) : n === undefined ? null : String(n);
  return h(
    "div",
    { className: `os-step os-step--${state}`, role: "listitem", "data-testid": testId, "data-state": state, "aria-current": state === "now" ? "step" : undefined },
    h("span", { className: "os-step__mark", "aria-hidden": true }, mark),
    h("span", { className: "os-step__word" }, word),
    h("span", { className: "os-step__end" }, end),
    detail ? h("span", { className: "os-step__detail" }, detail) : null,
  );
}

export function Steps({ children, label, testId }: { children?: ReactNode; label?: string; testId?: string }): ReactElement {
  return h("div", { className: "os-steps", role: "list", "aria-label": label, "data-testid": testId }, children);
}

// ---- sending: Topaz's loader ----

/** One loader cycle (1240 ms): every loader on screen flies on the same clock. */
export const DOTS_CYCLE_MS = LOADER_CYCLE_MS;

/** The negative delay that puts a loader created at `now` on the shared clock. */
export function dotsEpoch(now: number, cycle = DOTS_CYCLE_MS): number {
  return loaderEpoch(now, cycle);
}

/**
 * The sending indicator: Topaz's darts, small and repeating (profile section 9), in the accent;
 * still under reduced motion. Kept under its old name for the screens that call it.
 */
export function SendingDots({ testId }: { testId?: string }): ReactElement {
  return h(Loader, { className: "os-dots", testId });
}

// ---- seal, empty state, banner, setting row ----

/**
 * The seal after a signature (Onyx `.seal`): a 96 px disc on the accent wash with the approval
 * formation, stamped in over `motion.stampMs`; the result word, the approvals, one line of hint
 * and the signature row.
 */
export function Seal({ word, art, tone, children, hint, stamp = true, testId }: { word: string; art?: ReactNode; tone?: "stop"; children?: ReactNode; hint?: ReactNode; stamp?: boolean; testId?: string }): ReactElement {
  const cls = ["os-seal", tone === "stop" && "os-seal--stop", stamp && "os-seal--in"].filter(Boolean).join(" ");
  return h(
    "div",
    { className: cls, role: "status", "data-testid": testId },
    h("div", { className: "os-seal__disc", "aria-hidden": true }, art ?? h(Glyph, { name: tone === "stop" ? "x" : "check" })),
    h("p", { className: "os-seal__word" }, word),
    children,
    hint ? h("p", { className: "os-seal__hint" }, hint) : null,
  );
}

/** Onyx's empty state: a figure, a title, one line, an optional action. */
export function EmptyState({ art, title, children, action, testId }: { art?: ReactNode; title: string; children?: ReactNode; action?: ReactNode; testId?: string }): ReactElement {
  return h(
    "div",
    { className: "os-empty", "data-testid": testId },
    art ? h("div", { className: "os-empty__art", "aria-hidden": true }, art) : null,
    h("p", { className: "os-empty__title" }, title),
    children ? h("p", { className: "os-empty__text" }, children) : null,
    action ? h("div", { className: "os-empty__act" }, action) : null,
  );
}

export type BannerTone = "stop" | "review" | "pass" | "info";
const BANNER_GLYPH: Record<BannerTone, GlyphName> = { stop: "bang", review: "bang", pass: "check", info: "doc" };

/** Onyx's banner: a 24 px glyph in the tone's hue, a bold line and the detail. */
export function Banner({ tone = "info", title, children, testId }: { tone?: BannerTone; title: ReactNode; children?: ReactNode; testId?: string }): ReactElement {
  return h(
    "div",
    { className: tone === "info" ? "os-banner" : `os-banner os-banner--${tone}`, role: tone === "stop" ? "alert" : undefined, "data-testid": testId },
    h(Glyph, { name: BANNER_GLYPH[tone] }),
    h("div", null, h("p", { className: "os-banner__title" }, title), children ? h("p", { className: "os-banner__text" }, children) : null),
  );
}

/** Onyx's setting row: an icon, a label with a line under it, a value or chevron at the end. */
export function SetRow({ glyph, label, detail, end, href, onClick, testId }: { glyph?: GlyphName; label: ReactNode; detail?: ReactNode; end?: ReactNode; href?: string; onClick?: () => void; testId?: string }): ReactElement {
  const kids = [
    glyph ? h("span", { key: "i", className: "os-setrow__ico", "aria-hidden": true }, h(Glyph, { name: glyph })) : h("span", { key: "i" }),
    h("span", { key: "t" }, h("span", { className: "os-setrow__l" }, label), detail ? h("span", { className: "os-setrow__d" }, detail) : null),
    h("span", { key: "r", className: "os-setrow__r" }, end, href || onClick ? h(Glyph, { name: "right" }) : null),
  ];
  if (href) return h("a", { className: "os-setrow", href, "data-testid": testId }, ...kids);
  if (onClick) return h("button", { type: "button", className: "os-setrow", onClick, "data-testid": testId }, ...kids);
  return h("div", { className: "os-setrow", "data-testid": testId }, ...kids);
}
