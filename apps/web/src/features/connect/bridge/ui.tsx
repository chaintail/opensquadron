/**
 * Pieces the Cut 1 account screens share and the kit does not have yet. Each is a change request
 * to D-03; they read token roles only, through bridge.css.
 */
import "@opensquadron/ui-tokens/tokens.css";
import "./bridge.css";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, Ref } from "react";
import { tokens } from "@opensquadron/ui-tokens";
import { Button, Glyph, KitStyles, SectionHead } from "@opensquadron/ui-web";
import { qrMatrix } from "./qr.ts";

/** Wraps a screen: the kit stylesheet once, the column, and the screen's test id. */
export function Page({ testId, centre, rootRef, children }: { testId: string; centre?: boolean; rootRef?: Ref<HTMLDivElement>; children: ReactNode }) {
  return (
    <div ref={rootRef} className={centre ? "ob-page ob-page--centre" : "ob-page"} data-testid={testId}>
      <KitStyles />
      {children}
    </div>
  );
}

export function Head({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="ob-head">
      <h1 className="os-t-title" style={{ margin: 0 }}>{title}</h1>
      {action}
    </div>
  );
}

export function Group({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  const id = useId();
  return (
    <section className="ob-group" aria-labelledby={id} data-testid={testId}>
      <SectionHead title={title} id={id} />
      {children}
    </section>
  );
}

export function Card({ children, testId, className }: { children: ReactNode; testId?: string; className?: string }) {
  return (
    <div className={className ? `os-card ${className}` : "os-card"} data-testid={testId}>
      {children}
    </div>
  );
}

export function List({ children, label, testId }: { children: ReactNode; label?: string; testId?: string }) {
  return (
    <ul className="os-card ob-list" aria-label={label} data-testid={testId}>
      {children}
    </ul>
  );
}

export function Chevron() {
  return (
    <span className="ob-chev" aria-hidden="true">
      <Glyph name="right" />
    </span>
  );
}

/** The mark, drawn from the dart paths in tokens.json. */
export function Mark() {
  const { viewBox, darts } = tokens.mark;
  return (
    <svg viewBox={viewBox} role="img" aria-label="OpenSquadron" fill="currentColor">
      {Object.values(darts).map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export type Health = "ok" | "warn" | "danger";

/** Circle for ok, square for warn, diamond for danger; the word is for assistive technology. */
export function HealthDot({ health, testId }: { health: Health | "idle"; testId?: string }) {
  const word = { ok: "Healthy", warn: "Look twice", danger: "Stopped", idle: "Unknown" }[health];
  return <span className={`ob-dot ob-dot--${health}`} role="img" aria-label={word} data-testid={testId} />;
}

/** Three dots for the overflow button of a row. */
export function MoreButton({ label, onClick, testId }: { label: string; onClick: () => void; testId?: string }) {
  return (
    <button type="button" className="os-iconbtn ob-more" aria-label={label} onClick={onClick} data-testid={testId}>
      <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M6 12h.01M12 12h.01M18 12h.01" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" />
      </svg>
    </button>
  );
}

export function Dots() {
  return (
    <span className="ob-dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

export function Switch({ on, label, onChange, disabled, testId }: { on: boolean; label: string; onChange: (on: boolean) => void; disabled?: boolean; testId?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="ob-switch" disabled={disabled} data-testid={testId} onClick={() => onChange(!on)} />
  );
}

/** A row that carries a switch; the whole row toggles it. */
export function ToggleRow({ label, caption, on, onChange, disabled, testId }: { label: string; caption?: string; on: boolean; onChange: (on: boolean) => void; disabled?: boolean; testId?: string }) {
  return (
    <li>
      <div className="ob-row ob-row--toggle" onClick={(e) => { if (!disabled && e.target === e.currentTarget) onChange(!on); }}>
        <span className="ob-row__main" style={{ pointerEvents: "none" }}>
          <span className="os-t-label ob-row__name">{label}</span>
          {caption ? <span className="os-t-caption os-muted">{caption}</span> : null}
        </span>
        <Switch on={on} label={label} onChange={onChange} disabled={disabled} testId={testId} />
      </div>
    </li>
  );
}

export function Field({ label, error, hint, inputProps, trailing, testId, errorTestId }: {
  label: string;
  error?: string | undefined;
  hint?: string | undefined;
  inputProps: InputHTMLAttributes<HTMLInputElement>;
  trailing?: ReactNode;
  testId?: string;
  errorTestId?: string;
}) {
  const id = useId();
  const note = `${id}-note`;
  return (
    <div className="ob-field">
      <label htmlFor={id} className="os-t-label">{label}</label>
      <div className="ob-input-row">
        <input
          id={id}
          className="ob-input"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || hint ? note : undefined}
          data-testid={testId}
          {...inputProps}
        />
        {trailing}
      </div>
      {error ? (
        <p id={note} role="alert" className="ob-note ob-note--stop os-t-caption" data-testid={errorTestId}>
          <Glyph name="x" />
          {error}
        </p>
      ) : hint ? (
        <p id={note} className="ob-note os-t-caption">{hint}</p>
      ) : null}
    </div>
  );
}

export function Line({ tone, children, testId, live }: { tone?: "pass" | "review" | "stop"; children: ReactNode; testId?: string; live?: boolean }) {
  const glyph = tone === "pass" ? "check" : tone === "review" ? "bang" : tone === "stop" ? "x" : null;
  return (
    <p className={tone ? `ob-note ob-note--${tone} os-t-caption` : "ob-note os-t-caption"} data-testid={testId} role={live ? "status" : undefined}>
      {glyph ? <Glyph name={glyph} /> : null}
      <span>{children}</span>
    </p>
  );
}

/** Empty and error blocks: what is here (or what happened), how it fills (or the fix), one action. */
export function Notice({ title, body, action, tone, testId }: { title: string; body?: string; action?: ReactNode; tone?: "stop"; testId?: string }) {
  return (
    <div className={tone === "stop" ? "os-card ob-state ob-state--stop" : "os-card ob-state"} data-testid={testId} role={tone === "stop" ? "alert" : undefined}>
      <h2 className="os-t-heading">{title}</h2>
      {body ? <p className="os-t-body">{body}</p> : null}
      {action}
    </div>
  );
}

/** Shown over rows that came from the last good read when the next read failed. */
export function StaleBanner({ onRetry, testId, children }: { onRetry: () => void; testId?: string; children: ReactNode }) {
  return (
    <div className="ob-banner os-t-caption" role="status" data-testid={testId}>
      <Glyph name="clock" />
      <span>{children}</span>
      <Button small onClick={onRetry}>Try again</Button>
    </div>
  );
}

/** Stand-in rows in the final row height, so nothing moves when data arrives. */
export function RosterSkeleton({ rows, testId, label = "Loading" }: { rows: number; testId?: string; label?: string }) {
  return (
    <ul className="os-card ob-list" aria-busy="true" aria-label={label} data-testid={testId}>
      {Array.from({ length: rows }, (_, i) => (
        <li key={i} aria-hidden="true">
          <div className="ob-row ob-row--roster">
            <span className="ob-skel ob-skel--tile" />
            <span className="ob-row__main">
              <span className="ob-skel ob-skel--w1" />
              <span className="ob-skel ob-skel--w2" />
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function RowSkeleton({ rows, variant = "setting", testId }: { rows: number; variant?: "setting" | "wallet"; testId?: string }) {
  return (
    <ul className="os-card ob-list" aria-busy="true" aria-label="Loading" data-testid={testId}>
      {Array.from({ length: rows }, (_, i) => (
        <li key={i}>
          <div className={variant === "wallet" ? "ob-row ob-row--wallet" : "ob-row"}>
            {variant === "wallet" ? <span className="ob-skel ob-skel--icon" /> : null}
            <span className="ob-skel ob-skel--w1" />
            <span className="ob-skel ob-skel--w3" style={{ marginInlineStart: "auto" }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The link as a QR code. Dark modules are drawn in the text colour on the page colour. */
export function QrCode({ value, label, testId }: { value: string; label: string; testId?: string }) {
  const matrix = useMemo(() => qrMatrix(value), [value]);
  const n = matrix.length;
  const path = useMemo(() => {
    const parts: string[] = [];
    matrix.forEach((row, y) => {
      let x = 0;
      while (x < n) {
        if (!row[x]) { x++; continue; }
        let end = x;
        while (end < n && row[end]) end++;
        parts.push(`M${x} ${y}h${end - x}v1h${-(end - x)}z`);
        x = end;
      }
    });
    return parts.join("");
  }, [matrix, n]);
  return (
    <svg className="ob-qr" viewBox={`-4 -4 ${n + 8} ${n + 8}`} shapeRendering="crispEdges" role="img" aria-label={label} data-testid={testId}>
      <path d={path} fill="currentColor" />
    </svg>
  );
}

/** Rows of a Chip-like button list reuse this to stop a double submit while a promise runs. */
export function useBusy(): [boolean, <T>(job: () => Promise<T>) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const run = async <T,>(job: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try {
      return await job();
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  return [busy, run];
}

export function PrimaryButton(props: ButtonHTMLAttributes<HTMLButtonElement> & { testId?: string; small?: boolean; wide?: boolean }) {
  return <Button tone="primary" {...props} />;
}

export function EyeGlyph() {
  return (
    <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ width: "var(--spacing-5)", height: "var(--spacing-5)" }}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}
