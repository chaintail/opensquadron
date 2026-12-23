/**
 * Tags, chips, the segmented control, tabs and the checks grid (Onyx `.tag`, `.tag.prov`, `.seg`,
 * `.tabs`, `.checks`). Tag texts are fixed (profile section 12, rule 4). The keeper pair is two tags
 * side by side, "Request simulated" then "Fill by keeper": no separator dots. Colour is never the
 * only signal: every tag carries its word, status tags a glyph, the agent a hatch.
 */
import { createElement as h, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { Reading, Settlement, Source, UnixMs } from "@opensquadron/contracts";
import { age, countdown } from "../format/time.ts";
import { NBSP } from "../format/number.ts";
import { Glyph, type GlyphName } from "./glyph.ts";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * pass cleared wash, review caution wash, stop stop wash, machine the agent's hatch, you the accent
 * wash, ink `surface.inset` (On-chain), muted a `line.emphasis` ring.
 */
export type TagTone = "pass" | "review" | "stop" | "machine" | "you" | "ink" | "muted";
/** `dashed`: Policy (`line.strong`) and Experimental (amber); `solid`: Contradicted. */
export type TagVariant = "dashed" | "solid";

export const TAGS = {
  onChain: { text: "On-chain", tone: "ink", glyph: "cube" },
  policy: { text: "Policy", tone: "ink", variant: "dashed" },
  simulatedAsVault: { text: "Simulated as vault", tone: "pass" },
  notSimulated: { text: "Not simulated", tone: "review" },
  contradicted: { text: "Contradicted", tone: "stop", variant: "solid" },
  requestSimulated: { text: "Request simulated", tone: "you", glyph: "clock" },
  fillByKeeper: { text: "Fill by keeper", tone: "muted" },
  executeCheckPassed: { text: "Execute check passed", tone: "pass" },
  executeCheckFailed: { text: "Execute check failed", tone: "stop" },
  experimental: { text: "Experimental", tone: "review", variant: "dashed", glyph: "flask" },
  stale: { text: "Stale", tone: "muted" },
  agent: { text: "Agent", tone: "machine" },
} as const satisfies Record<string, { text: string; tone: TagTone; variant?: TagVariant; glyph?: GlyphName }>;

export type TagId = keyof typeof TAGS;

const TONE_GLYPH: Partial<Record<TagTone, GlyphName>> = { pass: "check", review: "bang", stop: "x" };

/** A fixed tag by id. */
export function Tag({ id, testId }: { id: TagId; testId?: string }): ReactElement {
  const t: { text: string; tone: TagTone; variant?: TagVariant; glyph?: GlyphName } = TAGS[id];
  return ToneTag({ tone: t.tone, variant: t.variant, glyph: t.glyph, children: t.text, testId });
}

/** A tag in a tone with its own word, for words a screen spec lists (settlement states, roles). */
export function ToneTag({ tone, variant, children, glyph, testId }: { tone: TagTone; variant?: TagVariant; children?: ReactNode; glyph?: GlyphName | null; testId?: string }): ReactElement {
  const g = glyph === null ? undefined : (glyph ?? TONE_GLYPH[tone]);
  const cls = ["os-tag", `os-tag--${tone}`, variant && `os-tag--${variant}`].filter(Boolean).join(" ");
  return h("span", { className: cls, "data-testid": testId }, g ? h(Glyph, { name: g }) : null, h("span", null, children));
}

/** The keeper pair, two tags side by side. */
export function KeeperTags(): ReactElement {
  return h("span", { className: "os-tags" }, h(Tag, { id: "requestSimulated" }), h(Tag, { id: "fillByKeeper" }));
}

export type CheckTone = "pass" | "review" | "stop" | "none";

const CHECK_TAG: Record<CheckTone, TagTone> = { pass: "pass", review: "review", stop: "stop", none: "muted" };

/** A check in a compact row, drawn as a tag ("Known address", "Price −0.4%"). */
export function CheckChip({ tone = "pass", children, testId }: { tone?: CheckTone; children?: ReactNode; testId?: string }): ReactElement {
  const g = TONE_GLYPH[CHECK_TAG[tone]];
  return h("span", { className: `os-chk os-chk--${tone} os-tag os-tag--${CHECK_TAG[tone]}`, "data-testid": testId }, g ? h(Glyph, { name: g }) : null, h("span", null, children));
}

export type CheckState = "pass" | "review" | "stop" | "keeper";

export interface CheckItem {
  key: string;
  state: CheckState;
  /** "Simulated as vault". */
  label: ReactNode;
  /** One short line under it: "Balances match". */
  detail?: ReactNode;
  testId?: string;
}

const CHECK_GLYPH: Record<CheckState, GlyphName> = { pass: "check", review: "bang", stop: "x", keeper: "clock" };

/**
 * The checks before you sign (Onyx `.checks`): a 24 px disc with a check, a warning or a cross,
 * the check's name and a short line. Two columns on phones, four from 720 to 1099 px, two again
 * from 1100 px beside the side column. "Fill by keeper" is the accent wash with a clock.
 */
export function Checks({ items, label = "Checks before you sign", testId }: { items: CheckItem[]; label?: string; testId?: string }): ReactElement {
  return h(
    "div",
    { className: "os-checks", role: "list", "aria-label": label, "data-testid": testId },
    ...items.map((c) =>
      h(
        "div",
        { key: c.key, className: `os-check os-check--${c.state}`, role: "listitem", "data-testid": c.testId, "data-state": c.state },
        h("span", { className: "os-check__disc", "aria-hidden": true }, h(Glyph, { name: CHECK_GLYPH[c.state] })),
        h("span", { className: "os-check__text" }, h("span", { className: "os-check__label" }, c.label), c.detail ? h("span", { className: "os-check__detail" }, c.detail) : null),
      ),
    ),
  );
}

export const SOURCE_NAMES: Record<Source, string> = {
  chain: "Chain",
  coingecko: "CoinGecko",
  cmc: "CoinMarketCap",
  pyth: "Pyth",
  jupiter: "Jupiter",
  dexscreener: "DexScreener",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

/** Measure the older of publication and observation. Neither clock may lie in the future.
 * The caller supplies the applicable limit, including any tighter trade-specific policy.
 */
export function readingAge(reading: Pick<Reading<unknown>, "observedAt" | "sourceAt" | "stale">, now: UnixMs, freshMs: number) {
  const { observedAt, sourceAt = observedAt } = reading;
  const valid = (at: UnixMs) => Number.isSafeInteger(at) && at > 0 && at <= now;
  const invalid = !valid(observedAt) || !valid(sourceAt);
  const elapsedMs = invalid ? 0 : now - Math.min(observedAt, sourceAt);
  return { invalid, elapsedMs, old: invalid || reading.stale || elapsedMs > freshMs };
}

/**
 * Provider and age, "Pyth 4 s" (Onyx `.tag.prov`): the source in ink, its age secondary. After the
 * reading's freshness limit, or when the reading is marked stale, it turns caution and adds "old".
 */
export function SourceChip({ reading, now, freshMs, testId }: { reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">; now: UnixMs; freshMs: number; testId?: string }): ReactElement {
  const { elapsedMs, old, invalid } = readingAge(reading, now, freshMs);
  const when = invalid ? `time${NBSP}invalid` : `${age(elapsedMs)}${old ? `${NBSP}old` : ""}`;
  return h(
    "span",
    { className: old ? "os-src os-src--old" : "os-src", "data-testid": testId },
    old ? h(Glyph, { name: "bang" }) : null,
    h("b", null, SOURCE_NAMES[reading.source]),
    h("span", { className: "os-sr" }, NBSP),
    h("span", null, when),
  );
}

/** Milliseconds until the next whole second of a countdown, so every chip ticks on the same beat. */
function untilNextTick(remaining: number): number {
  const r = remaining % 1000;
  return r <= 0 ? 1000 : r;
}

/**
 * "Unlocks in 0:42", then "Ready to execute". Ticks once a second on the second boundary of the
 * remaining time; digits are tabular so the chip never changes width. Pass `now` for a still frame.
 */
export function CountdownChip({ executableAt, now, testId }: { executableAt: UnixMs; now?: UnixMs; testId?: string }): ReactElement {
  const [t, setT] = useState(() => now ?? Date.now());
  useEffect(() => {
    if (now !== undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const n = Date.now();
      setT(n);
      const left = executableAt - n;
      if (left > 0) timer = setTimeout(tick, untilNextTick(left));
    };
    timer = setTimeout(tick, untilNextTick(executableAt - Date.now()));
    return () => clearTimeout(timer);
  }, [executableAt, now]);
  const current = now ?? t;
  const left = executableAt - current;
  if (left <= 0) return h("span", { className: "os-src os-src--pass", "data-testid": testId }, h(Glyph, { name: "check" }), "Ready to execute");
  return h("span", { className: "os-src os-src--you", "data-testid": testId, role: "timer" }, h(Glyph, { name: "clock" }), `Unlocks in${NBSP}${countdown(left)}`);
}

const SETTLEMENT: Record<Settlement["state"], { text: string; tone: TagTone }> = {
  pending: { text: "Waiting for keeper", tone: "review" },
  filled: { text: "Filled", tone: "pass" },
  refundPending: { text: "Refund pending", tone: "review" },
  refunded: { text: "Refunded", tone: "muted" },
  failed: { text: "Failed", tone: "stop" },
};

/** Settlement state of a keeper request. The cleared hue is for "Filled" only. */
export function SettlementChip({ settlement, testId }: { settlement: Pick<Settlement, "state">; testId?: string }): ReactElement {
  const s = SETTLEMENT[settlement.state];
  return ToneTag({ tone: s.tone, children: s.text, glyph: settlement.state === "pending" ? "clock" : undefined, testId });
}

/** A range or filter button (Onyx `.rangebar button`): 44 px, `surface.inset` when pressed. */
export function Chip({ pressed, onClick, count, children, testId }: { pressed?: boolean; onClick?: () => void; count?: number; children?: ReactNode; testId?: string }): ReactElement {
  return h(
    "button",
    { type: "button", className: "os-chip", "aria-pressed": pressed ?? false, onClick, "data-testid": testId },
    children,
    count === undefined ? null : h("span", { className: "os-n" }, String(count)),
  );
}

export interface SegmentOption<V extends string> {
  value: V;
  label: ReactNode;
  count?: number;
  testId?: string;
  /** Tabs only: the id of the panel this tab shows (`aria-controls`). */
  controls?: string;
}

/** Arrow keys, Home and End move the choice among the options, as a radio group and a tab list do. */
function moveKey<V extends string>(key: string, options: SegmentOption<V>[], value: V): V | null {
  const i = options.findIndex((o) => o.value === value);
  const n = options.length;
  if (n === 0) return null;
  const at = (k: number) => options[((k % n) + n) % n]?.value ?? null;
  if (key === "ArrowRight" || key === "ArrowDown") return at(i + 1);
  if (key === "ArrowLeft" || key === "ArrowUp") return at(i - 1);
  if (key === "Home") return at(0);
  if (key === "End") return at(n - 1);
  return null;
}

/** Roving focus: only the chosen option (or the first, when none is chosen) is a tab stop. */
function useRoving<V extends string>(options: SegmentOption<V>[], value: V, onChange: (v: V) => void) {
  const box = useRef<HTMLDivElement | null>(null);
  const stop = options.some((o) => o.value === value) ? value : options[0]?.value;
  const onKeyDown = (e: { key: string; preventDefault(): void }) => {
    const next = moveKey(e.key, options, value);
    if (next === null) return;
    e.preventDefault();
    if (next !== value) onChange(next);
    const i = options.findIndex((o) => o.value === next);
    box.current?.querySelectorAll<HTMLButtonElement>(":scope > button")[i]?.focus();
  };
  return { box, stop, onKeyDown };
}

/**
 * Onyx's segmented control: a 14 px radius track on `surface.inset`, the chosen segment a 10 px
 * thumb on `surface.field` with a `line.emphasis` ring that slides to the choice over
 * `motion.normalMs` (profile section 8). `compact` is 40 px with a 48 px hit area. A radio group:
 * arrows, Home and End move the choice; one tab stop.
 */
export function Segmented<V extends string>({ options, value, onChange, label, compact, testId }: { options: SegmentOption<V>[]; value: V; onChange: (v: V) => void; label: string; compact?: boolean; testId?: string }): ReactElement {
  const { box, stop, onKeyDown } = useRoving(options, value, onChange);
  // The thumb is measured from the chosen button, so labels of any width keep it in place. Until
  // it is measured (and with no script) the chosen button draws its own thumb.
  useIsoLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const place = () => {
      const on = el.querySelector<HTMLElement>(':scope > button[aria-checked="true"]');
      if (!on) {
        el.classList.remove("has-thumb");
        return;
      }
      el.style.setProperty("--os-thumb-x", `${on.offsetLeft}px`);
      el.style.setProperty("--os-thumb-w", `${on.offsetWidth}px`);
      if (el.classList.contains("has-thumb")) return;
      // First placement lands without sliding; later choices slide.
      el.classList.add("has-thumb");
      requestAnimationFrame(() => el.classList.add("is-live"));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [value, options.length]);
  return h(
    "div",
    { ref: box, className: compact ? "os-seg os-seg--compact" : "os-seg", role: "radiogroup", "aria-label": label, "data-testid": testId, onKeyDown },
    ...options.map((o) =>
      h(
        "button",
        { key: o.value, type: "button", role: "radio", "aria-checked": o.value === value, tabIndex: o.value === stop ? 0 : -1, "data-testid": o.testId, onClick: () => onChange(o.value) },
        o.label,
        o.count === undefined ? null : h("span", { className: "os-n" }, String(o.count)),
      ),
    ),
  );
}

/**
 * Underline tabs for list tabs (Onyx `.tabs`): a 3 px accent bar under the current tab. A tab list:
 * arrows, Home and End move the choice; one tab stop; `controls` links a tab to its panel.
 */
export function Tabs<V extends string>({ options, value, onChange, label, testId }: { options: SegmentOption<V>[]; value: V; onChange: (v: V) => void; label: string; testId?: string }): ReactElement {
  const { box, stop, onKeyDown } = useRoving(options, value, onChange);
  return h(
    "div",
    { ref: box, className: "os-tabs", role: "tablist", "aria-label": label, "data-testid": testId, onKeyDown },
    ...options.map((o) =>
      h(
        "button",
        { key: o.value, type: "button", role: "tab", "aria-selected": o.value === value, "aria-controls": o.controls, tabIndex: o.value === stop ? 0 : -1, "data-testid": o.testId, onClick: () => onChange(o.value) },
        o.label,
        o.count === undefined ? null : h("span", { className: "os-n" }, String(o.count)),
      ),
    ),
  );
}
