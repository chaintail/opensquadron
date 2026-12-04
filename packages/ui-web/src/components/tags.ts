/**
 * Tags and chips with fixed text (docs/design/screens/cut1/README.md, "Tags and chips").
 * The keeper line is two tags side by side, "Request simulated" then "Fill by keeper": no
 * separator dots. Colour is never the only signal: every tag carries its word, verdict tags a glyph.
 */
import { createElement as h, useEffect, useState, type ReactElement, type ReactNode } from "react";
import type { Reading, Settlement, Source, UnixMs } from "@opensquadron/contracts";
import { age, countdown } from "../format/time.ts";
import { NBSP } from "../format/number.ts";
import { Glyph, type GlyphName } from "./glyph.ts";

export type TagTone = "pass" | "review" | "stop" | "machine" | "you" | "ink" | "muted";

export const TAGS = {
  onChain: { text: "On-chain", tone: "ink" },
  policy: { text: "Policy", tone: "machine" },
  simulatedAsVault: { text: "Simulated as vault", tone: "pass" },
  notSimulated: { text: "Not simulated", tone: "review" },
  contradicted: { text: "Contradicted", tone: "stop" },
  requestSimulated: { text: "Request simulated", tone: "pass" },
  fillByKeeper: { text: "Fill by keeper", tone: "ink" },
  executeCheckPassed: { text: "Execute check passed", tone: "pass" },
  executeCheckFailed: { text: "Execute check failed", tone: "stop" },
  experimental: { text: "Experimental", tone: "review" },
  stale: { text: "Stale", tone: "muted" },
  agent: { text: "Agent", tone: "machine" },
} as const satisfies Record<string, { text: string; tone: TagTone }>;

export type TagId = keyof typeof TAGS;

const TONE_GLYPH: Partial<Record<TagTone, GlyphName>> = { pass: "check", review: "bang", stop: "x" };

/** A fixed tag by id. */
export function Tag({ id, testId }: { id: TagId; testId?: string }): ReactElement {
  const t = TAGS[id];
  return ToneTag({ tone: t.tone, children: t.text, testId });
}

/** A tag in a tone with its own word, for words a screen spec lists (settlement states, roles). */
export function ToneTag({ tone, children, glyph, testId }: { tone: TagTone; children?: ReactNode; glyph?: GlyphName | null; testId?: string }): ReactElement {
  const g = glyph === null ? undefined : (glyph ?? TONE_GLYPH[tone]);
  return h("span", { className: `os-tag os-tag--${tone}`, "data-testid": testId }, g ? h(Glyph, { name: g }) : null, children);
}

/** The keeper pair, side by side. */
export function KeeperTags(): ReactElement {
  return h("span", { className: "os-tags" }, h(Tag, { id: "requestSimulated" }), h(Tag, { id: "fillByKeeper" }));
}

export type CheckTone = "pass" | "review" | "stop" | "none";

/** A dot and a short word, for the foot of a flight strip ("Known address", "Price −0.4%"). */
export function CheckChip({ tone = "pass", children, testId }: { tone?: CheckTone; children?: ReactNode; testId?: string }): ReactElement {
  return h("span", { className: tone === "pass" ? "os-chk" : `os-chk os-chk--${tone}`, "data-testid": testId }, children);
}

export const SOURCE_NAMES: Record<Source, string> = {
  chain: "Chain",
  coingecko: "CoinGecko",
  cmc: "CoinMarketCap",
  pyth: "Pyth",
  jupiter: "Jupiter",
  percolator: "Percolator",
  phoenix: "Phoenix",
};

/**
 * Provider and age, "Pyth 4 s". After the reading's freshness limit, or when the reading is marked
 * stale, it turns the review colour and adds "old": "Pyth 2 min old".
 */
export function SourceChip({ reading, now, freshMs, testId }: { reading: Pick<Reading<unknown>, "source" | "observedAt" | "sourceAt" | "stale">; now: UnixMs; freshMs: number; testId?: string }): ReactElement {
  const at = reading.sourceAt ?? reading.observedAt;
  const elapsed = Math.max(0, now - at);
  const old = reading.stale || elapsed > freshMs;
  const text = `${SOURCE_NAMES[reading.source]}${NBSP}${age(elapsed)}${old ? `${NBSP}old` : ""}`;
  return h("span", { className: old ? "os-src os-src--old" : "os-src", "data-testid": testId }, old ? h(Glyph, { name: "bang" }) : null, text);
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
  pending: { text: "Waiting for keeper", tone: "muted" },
  filled: { text: "Filled", tone: "pass" },
  refundPending: { text: "Refund pending", tone: "review" },
  refunded: { text: "Refunded", tone: "muted" },
  failed: { text: "Failed", tone: "stop" },
};

/** Settlement state of a keeper request. The pass colour is for "Filled" only. */
export function SettlementChip({ settlement, testId }: { settlement: Pick<Settlement, "state">; testId?: string }): ReactElement {
  const s = SETTLEMENT[settlement.state];
  return ToneTag({ tone: s.tone, children: s.text, glyph: settlement.state === "pending" ? "clock" : undefined, testId });
}

/** A filter chip, 36 px tall, pressed state shown in ink. */
export function Chip({ pressed, onClick, count, children, testId }: { pressed?: boolean; onClick?: () => void; count?: number; children?: ReactNode; testId?: string }): ReactElement {
  return h(
    "button",
    { type: "button", className: "os-chip", "aria-pressed": pressed ?? false, onClick, "data-testid": testId },
    children,
    count === undefined ? null : h("span", { className: "os-n" }, String(count)),
  );
}
