import { useRef } from "react";
import type { KeyboardEvent } from "react";

export interface Segment {
  value: string;
  label: string;
}

/**
 * A segmented control: one choice of a few, always visible. Arrow keys move the choice, Home and
 * End jump to the ends. No motion: it is used many times a day, so the change is instant.
 */
export function Segmented({
  segments,
  value,
  onChange,
  label,
  testId,
  disabled,
}: {
  segments: readonly Segment[];
  value: string;
  onChange: (value: string) => void;
  label: string;
  testId?: string;
  disabled?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (to: number) => {
    const next = segments[(to + segments.length) % segments.length];
    if (!next) return;
    onChange(next.value);
    refs.current[(to + segments.length) % segments.length]?.focus();
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(segments.length - 1);
    else return;
    e.preventDefault();
  };
  return (
    <div className="s06-seg" role="radiogroup" aria-label={label} data-testid={testId}>
      {segments.map((s, i) => (
        <button
          key={s.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={s.value === value}
          tabIndex={s.value === value ? 0 : -1}
          disabled={disabled}
          className="s06-seg__item os-t-label"
          data-testid={testId ? `${testId}-${s.value}` : undefined}
          onClick={() => onChange(s.value)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
}
