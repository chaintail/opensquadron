import { useLayoutEffect, useRef } from "react";
import { Segmented as KitSegmented } from "@opensquadron/ui-web";

export interface Segment {
  value: string;
  label: string;
}

/**
 * Vault selector built on the kit's Onyx Segmented control (sliding measured thumb, arrow/Home/End
 * roving focus). Keeps the exact geometry while disabled during loading so nothing shifts.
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
  const holder = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = holder.current?.querySelector<HTMLElement>(".os-seg");
    const chosen = bar?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!bar || !chosen) return;
    const gap = bar.clientLeft;
    const left = chosen.offsetLeft - gap;
    const right = left + chosen.offsetWidth;
    if (left < bar.scrollLeft) bar.scrollLeft = left;
    else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth;
  }, [value, disabled, segments.length]);
  if (disabled) {
    return (
      <div className="os-seg s06-seg is-disabled" role="radiogroup" aria-label={label} aria-disabled="true" data-testid={testId}>
        {segments.map((s) => (
          <button
            key={s.value}
            type="button"
            role="radio"
            aria-checked={s.value === value}
            tabIndex={-1}
            disabled
            data-testid={testId ? `${testId}-${s.value}` : undefined}
          >
            {s.label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="s06-seg" ref={holder}>
      <KitSegmented
        label={label}
        testId={testId}
        value={value}
        onChange={onChange}
        options={segments.map((s) => ({
          value: s.value,
          label: s.label,
          testId: testId ? `${testId}-${s.value}` : undefined,
        }))}
      />
    </div>
  );
}
