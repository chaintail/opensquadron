/**
 * Pieces S04 needs and the kit does not have yet: a labelled field, a segmented choice, a permission
 * chip, a stepper, the verdict mark. Each is a change request to D-03; they read token roles only,
 * through create.css, and the first one the kit gains replaces its copy here.
 */
import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { Mark } from "./model.ts";

/** A bar the size of the value it stands for, so nothing moves when data arrives. */
export function Skel({ wide }: { wide?: boolean }) {
  return <span className={wide ? "s04-skel s04-skel--wide" : "s04-skel"} aria-hidden />;
}

/** A label, the control, then its message `space.1` below. */
export function Field({ label, htmlFor, id, message, control, children, testId }: { label: string; htmlFor?: string; id?: string; message?: string | undefined; control: ReactNode; children?: ReactNode; testId?: string }) {
  return (
    <div className="s04-field" data-testid={testId}>
      <label className="os-t-placard s04-label" htmlFor={htmlFor}>{label}</label>
      {control}
      {message ? <p className="s04-msg os-t-caption" role="alert" id={id}>{message}</p> : null}
      {children}
    </div>
  );
}

/** The verdict mark: a circle for pass, a square for look, a diamond for stop. The word is for assistive technology. */
export function VerdictMark({ mark, word }: { mark: Mark; word: string }) {
  return <span className={`s04-mark s04-mark--${mark}`} role="img" aria-label={word} />;
}

export interface Choice {
  value: string;
  label: string;
}

/**
 * One choice of a few, always visible. Arrow keys move the choice, Home and End jump to the ends.
 * No motion: the change is instant, because it is used while filling a form, not watched.
 */
export function Segmented({ choices, value, onChange, label, testId }: { choices: readonly Choice[]; value: string; onChange: (value: string) => void; label: string; testId?: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (to: number) => {
    const at = (to + choices.length) % choices.length;
    const next = choices[at];
    if (!next) return;
    onChange(next.value);
    refs.current[at]?.focus();
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(choices.length - 1);
    else return;
    e.preventDefault();
  };
  return (
    <div className="s04-seg" role="radiogroup" aria-label={label} data-testid={testId}>
      {choices.map((c, i) => (
        <button
          key={c.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={c.value === value}
          tabIndex={c.value === value ? 0 : -1}
          className="s04-seg__item os-t-label"
          data-testid={testId ? `${testId}-${c.value}` : undefined}
          onClick={() => onChange(c.value)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

/** A permission chip: on is filled ink, off is outlined. 44 px tall hit area. */
export function PermissionChip({ label, on, onChange, accessible, testId }: { label: string; on: boolean; onChange: (on: boolean) => void; accessible: string; testId?: string }) {
  return (
    <button type="button" className="s04-perm os-t-label" aria-pressed={on} aria-label={accessible} data-testid={testId} onClick={() => onChange(!on)}>
      <span aria-hidden>{label}</span>
    </button>
  );
}

function Sign({ plus }: { plus?: boolean }) {
  return (
    <svg className="s04-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={plus ? "M12 5v14M5 12h14" : "M5 12h14"} />
    </svg>
  );
}

/** A stepper: fewer, the value, more. Both buttons are 44 px or more. */
export function Stepper({ value, label, min, max, onChange, decrease, increase, disabled, testId }: { value: number; label: ReactNode; min: number; max: number; onChange: (value: number) => void; decrease: string; increase: string; disabled?: boolean; testId?: string }) {
  return (
    <div className="s04-stepper" data-testid={testId}>
      <button type="button" className="os-iconbtn s04-step" aria-label={decrease} disabled={disabled || value <= min} onClick={() => onChange(value - 1)} data-testid={testId ? `${testId}-less` : undefined}>
        <Sign />
      </button>
      <output className="os-t-figure s04-stepper__value" data-numeric="" aria-live="polite" data-testid={testId ? `${testId}-value` : undefined}>{label}</output>
      <button type="button" className="os-iconbtn s04-step" aria-label={increase} disabled={disabled || value >= max} onClick={() => onChange(value + 1)} data-testid={testId ? `${testId}-more` : undefined}>
        <Sign plus />
      </button>
    </div>
  );
}

/** The remove icon of a member row. */
export function RemoveIcon() {
  return (
    <svg className="s04-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </svg>
  );
}

/**
 * An address field: mono, wraps anywhere so the whole key is readable and checkable, grows with its
 * text. A textarea of one line to start with; Enter does nothing.
 */
export function AddressInput({ value, onChange, placeholder, label, invalid, describedBy, testId }: { value: string; onChange: (value: string) => void; placeholder: string; label: string; invalid: boolean; describedBy: string | undefined; testId: string }) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      className="s04-input s04-address os-t-mono"
      data-testid={testId}
      aria-label={label}
      aria-invalid={invalid ? true : undefined}
      aria-describedby={describedBy}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      placeholder={placeholder}
      value={value}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.preventDefault();
      }}
      onChange={(e) => onChange(e.target.value.replace(/\s+/g, ""))}
    />
  );
}
