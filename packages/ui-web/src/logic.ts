/**
 * Pure logic behind the components: hold labels and progress, formation darts, sparkline geometry.
 * No DOM here, so every rule is tested on Node.
 */
import type { Exact } from "@opensquadron/contracts";
import { compareExact, ratioBetween } from "./format/number.ts";

// ---- hold to confirm ----

export type HoldVerb = "approve" | "reject" | "execute" | "cancel";

const VERB: Record<HoldVerb, string> = { approve: "approve", reject: "reject", execute: "execute", cancel: "cancel" };

export interface HoldLabels {
  idle: string;
  holding: string;
  done: string;
  /** Accessible name: the visible verb plus the object, "Hold to approve proposal 3". */
  accessible: string;
}

/** Labels for a hold button. `anyway` is the acknowledged form, "Hold to approve anyway". */
export function holdLabels(verb: HoldVerb, object: string, anyway = false): HoldLabels {
  const idle = `Hold to ${VERB[verb]}${anyway ? " anyway" : ""}`;
  return { idle, holding: "Keep holding", done: "Opening wallet", accessible: `Hold to ${VERB[verb]} ${object}`.trim() };
}

/** Fill fraction 0..1 after `elapsed` ms of a hold lasting `duration` ms. Linear. */
export function holdProgress(elapsed: number, duration: number): number {
  if (duration <= 0) return 1;
  return Math.min(1, Math.max(0, elapsed / duration));
}

/** Reads "1100ms" or "1.1s" from a CSS custom property value. */
export function parseDuration(css: string, fallback: number): number {
  const t = css.trim();
  const ms = /^([0-9.]+)ms$/.exec(t);
  if (ms?.[1]) return Number(ms[1]);
  const s = /^([0-9.]+)s$/.exec(t);
  if (s?.[1]) return Number(s[1]) * 1000;
  return fallback;
}

// ---- formation ----

export type DartState = "approved" | "pending" | "yours" | "rejected";

export interface FormationInput {
  /** Members with the Vote permission. */
  voters: number;
  threshold: number;
  approved: number;
  rejected: number;
  /** Your vote is still open on this proposal. */
  yourTurn?: boolean;
  /** The proposal is rejected: the count reads "1 rejected". */
  isRejected?: boolean;
}

export interface FormationModel {
  darts: DartState[];
  /** The gate line sits after this many darts. */
  gateAfter: number;
  met: boolean;
  /** "1 of 2" or "1 rejected"; the first number is bold. */
  count: { strong: string; rest: string };
  /** "1 of 2 approvals". */
  accessible: string;
}

export function formation(input: FormationInput): FormationModel {
  const n = Math.max(0, input.voters);
  const t = Math.min(Math.max(1, input.threshold), Math.max(1, n));
  const ap = Math.min(input.approved, n);
  const rj = Math.min(input.rejected, n - ap);
  const darts: DartState[] = [];
  for (let i = 0; i < n; i++) {
    if (i < ap) darts.push("approved");
    else if (i >= n - rj) darts.push("rejected");
    else if (input.yourTurn && i === ap) darts.push("yours");
    else darts.push("pending");
  }
  const met = ap >= t;
  const count = input.isRejected ? { strong: String(rj), rest: " rejected" } : { strong: String(ap), rest: ` of ${t}` };
  const accessible = input.isRejected ? `${rj} rejected` : `${ap} of ${t} approvals`;
  return { darts, gateAfter: t, met, count, accessible };
}

// ---- sparkline ----

export interface SparkGeometry {
  line: string;
  area: string;
  end: { x: number; y: number };
  /** Every value's point, in order, for probing. */
  points: { x: number; y: number }[];
  low: Exact;
  high: Exact;
}

/**
 * Path data for a line through `values` drawn in a `width` by `height` box with `pad` px kept
 * above and below. Values are exact strings; only screen coordinates are numbers.
 */
export function sparkGeometry(values: readonly Exact[], width: number, height: number, pad = 4): SparkGeometry | null {
  if (values.length === 0 || width <= 0 || height <= 0) return null;
  let low = values[0] as Exact;
  let high = values[0] as Exact;
  for (const v of values) {
    if (compareExact(v, low) < 0) low = v;
    if (compareExact(v, high) > 0) high = v;
  }
  const n = values.length;
  const x = (i: number) => (n === 1 ? width : (i / (n - 1)) * width);
  const y = (v: Exact) => pad + (1 - ratioBetween(v, low, high)) * (height - pad * 2);
  const r = (k: number) => Math.round(k * 10) / 10;
  const pts = values.map((v, i) => [r(x(i)), r(y(v))] as const);
  const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px} ${py}`).join(" ");
  const area = `${line} L${r(width)} ${r(height)} L${pts[0]?.[0] ?? 0} ${r(height)}Z`;
  const last = pts[pts.length - 1] ?? [0, 0];
  return { line, area, end: { x: last[0], y: last[1] }, points: pts.map(([px, py]) => ({ x: px, y: py })), low, high };
}
