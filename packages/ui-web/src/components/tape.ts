/**
 * The ratio tape and the plain range, lifted from the S20 bridge (apps/web/src/features/hedge) on
 * the reference entry's `.tape`: a hatched fill in the machine colour on a well, a tick every 10%,
 * and the planner's marker, a line with a pointer on top and a diamond knob below. A native range
 * input lies over the tape, so keyboard, touch and assistive technology work as on any slider.
 *
 * Dragging moves the marker with the finger and no animation; on release it settles to the nearest
 * detent over `motion.fastMs`. Keys move it one step at a time and never snap.
 */
import { createElement as h, useRef, useState, type ReactElement, type ReactNode } from "react";

/** The nearest detent to `value`, inside `min`..`max`. */
export function snapToDetent(value: number, detent: number, min = 0, max = 100): number {
  if (!(detent > 0)) return Math.min(max, Math.max(min, value));
  const snapped = min + Math.round((value - min) / detent) * detent;
  return Math.min(max, Math.max(min, snapped));
}

/** Position of `value` along the track, as a percentage. */
export function tapePercent(value: number, min = 0, max = 100): number {
  if (max <= min) return 0;
  return Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100));
}

export interface TapeProps {
  value: number;
  onChange: (value: number) => void;
  /** Called when the finger lifts (with the settled value) and on key release. */
  onRelease?: (value: number) => void;
  /** Accessible name: "Hedge ratio". */
  label: string;
  /** Spoken value: "50% hedged". */
  valueText?: (value: number) => string;
  min?: number;
  max?: number;
  step?: number;
  /** Release settles to a multiple of this; 0 keeps the value where the finger left it. */
  detent?: number;
  disabled?: boolean;
  /** Labels under the tape, spread from start to end: "0%", "50%", "100%". */
  scale?: ReactNode[];
  testId?: string;
  inputTestId?: string;
}

export function Tape({ value, onChange, onRelease, label, valueText, min = 0, max = 100, step = 1, detent = 5, disabled, scale, testId, inputTestId }: TapeProps): ReactElement {
  const [settling, setSettling] = useState(false);
  const dragging = useRef(false);
  const at = `${tapePercent(value, min, max)}%`;
  const release = (raw: number) => {
    if (!dragging.current) return;
    dragging.current = false;
    const settled = snapToDetent(raw, detent, min, max);
    if (settled !== raw) {
      // The marker glides the last few pixels to the detent; no transition runs when it is already there.
      setSettling(true);
      onChange(settled);
    }
    onRelease?.(settled);
  };
  const read = (e: { target: unknown }) => Number((e.target as HTMLInputElement).value);
  const tape = h(
    "div",
    { className: settling ? "os-tape is-settling" : "os-tape", "data-testid": testId, "data-value": value, onTransitionEnd: () => setSettling(false) },
    h("span", { className: "os-tape__track", "aria-hidden": true }, h("span", { className: "os-tape__fill os-p-hatch", style: { width: at } })),
    h("span", { className: "os-tape__ticks", "aria-hidden": true }),
    h("span", { className: "os-tape__mk", style: { left: at }, "aria-hidden": true }),
    h("input", {
      type: "range",
      min,
      max,
      step,
      value,
      disabled,
      "aria-label": label,
      "aria-valuetext": valueText?.(value),
      "data-testid": inputTestId,
      onPointerDown: () => {
        dragging.current = true;
        setSettling(false);
      },
      onChange: (e: { target: unknown }) => onChange(read(e)),
      onPointerUp: (e: { target: unknown }) => release(read(e)),
      onPointerCancel: (e: { target: unknown }) => release(read(e)),
      onKeyUp: (e: { key: string; target: unknown }) => {
        if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End" || e.key.startsWith("Page")) onRelease?.(read(e));
      },
    }),
  );
  if (!scale?.length) return tape;
  return h("div", { className: "os-tapebox" }, tape, h("div", { className: "os-tape__scale os-t-mono-small", "aria-hidden": true }, ...scale.map((s, i) => h("span", { key: i }, s))));
}

export interface RangeProps {
  value: number;
  onChange: (value: number) => void;
  label: string;
  valueText?: (value: number) => string;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  testId?: string;
}

/** A plain range in the machine colour with a 44 px hit area: the price-move control of S20. */
export function Range({ value, onChange, label, valueText, min = 0, max = 100, step = 1, disabled, testId }: RangeProps): ReactElement {
  return h("input", {
    className: "os-range",
    type: "range",
    min,
    max,
    step,
    value,
    disabled,
    "aria-label": label,
    "aria-valuetext": valueText?.(value),
    "data-testid": testId,
    onChange: (e: { target: unknown }) => onChange(Number((e.target as HTMLInputElement).value)),
  });
}
