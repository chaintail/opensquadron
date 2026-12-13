/**
 * The five forms of the change flow. Each form only edits the draft; what the draft means, and
 * whether it is ready, is decided by model.ts. Every control is at least `layout.touchTarget` high.
 */
import { useId, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";
import { Glyph, KeyText, Tag, ToneTag, NBSP, shortKey } from "@opensquadron/ui-web";
import { timeLockText } from "../members/model.ts";
import { W } from "../members/words.ts";
import { KINDS, TIME_LOCK_PRESETS, voters } from "./model.ts";
import type { Draft, Kind } from "./model.ts";
import { C } from "./words.ts";

type Patch = (p: Partial<Draft>) => void;

/** A label above a control and its message under it. */
function Field({ label, htmlFor, message, id, children, testId }: { label: string; htmlFor?: string; message?: string | null; id?: string; children: ReactNode; testId?: string }) {
  return (
    <div className="wc-field" data-testid={testId}>
      <label className="os-t-placard wc-label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {message ? (
        <p className="wc-msg os-t-caption" role="alert" id={id}>
          {message}
        </p>
      ) : null}
    </div>
  );
}

/** One choice of a few, always visible. Arrow keys move the choice. */
function Choice<T extends string>({ value, options, onChange, label, testId, wrap, grid, disabled }: { disabled?: boolean; grid?: boolean; value: T; options: readonly { value: T; label: ReactNode; testId?: string; now?: boolean }[]; onChange: (v: T) => void; label: string; testId?: string; wrap?: boolean }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  // A blank or custom number still needs a Tab stop in the preset group.
  const entry = Math.max(0, options.findIndex((option) => option.value === value));
  const move = (to: number) => {
    const i = (to + options.length) % options.length;
    const next = options[i];
    if (!next) return;
    onChange(next.value);
    refs.current[i]?.focus();
  };
  const onKey = (e: KeyboardEvent, i: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") move(i - 1);
    else return;
    e.preventDefault();
  };
  return (
    <div className={grid ? "wc-choice wc-choice--grid" : wrap ? "wc-choice wc-choice--wrap" : "wc-choice"} role="radiogroup" aria-label={label} data-testid={testId}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={disabled}
          tabIndex={i === entry ? 0 : -1}
          className="wc-choice__item os-t-label"
          data-testid={o.testId}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {o.label}
          {o.now ? <ToneTag tone="muted" glyph={null}>{C.now}</ToneTag> : null}
        </button>
      ))}
    </div>
  );
}

export function KindPicker({ value, onChange }: { value: Kind; onChange: (k: Kind) => void }) {
  return (
    <Field label={C.kindLabel} testId="wc-kind">
      <Choice grid value={value} onChange={onChange} label={C.kindLabel} testId="wc-kinds" options={KINDS.map((k) => ({ value: k, label: C.kinds[k], testId: `wc-kind-${k}` }))} />
    </Field>
  );
}

function KeyField({ id, value, onChange, message, testId, disabled }: { id: string; value: string; onChange: (v: string) => void; message: string | null; testId: string; disabled?: boolean }) {
  return (
    <div className={message ? "wc-box has-error" : "wc-box"}>
      <input
        id={id}
        className="wc-input os-t-mono"
        data-testid={testId}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        placeholder={C.keyHint}
        value={value}
        disabled={disabled}
        aria-invalid={message ? true : undefined}
        onChange={(e) => onChange(e.target.value.replace(/\s+/g, ""))}
      />
    </div>
  );
}

export function AddForm({ draft, patch, message, disabled }: { draft: Draft; patch: Patch; message: string | null; disabled: boolean }) {
  const id = useId();
  const perms: { id: "addPropose" | "addVote" | "addExecute"; word: string; test: string }[] = [
    { id: "addPropose", word: W.propose, test: "wc-add-propose" },
    { id: "addVote", word: W.vote, test: "wc-add-vote" },
    { id: "addExecute", word: W.execute, test: "wc-add-execute" },
  ];
  return (
    <>
      <Field label={C.newKey} htmlFor={id} message={message} testId="wc-add-key-field">
        <KeyField id={id} value={draft.addKey} onChange={(v) => patch({ addKey: v })} message={message} testId="wc-add-key" disabled={disabled} />
      </Field>
      <Field label={C.permissions}>
        <ul className="wc-perms" aria-label={C.permissions}>
          {perms.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                role="switch"
                aria-checked={draft[p.id]}
                className={draft[p.id] ? "wc-perm is-on os-t-mono-small" : "wc-perm is-off os-t-mono-small"}
                data-on={draft[p.id]}
                data-testid={p.test}
                disabled={disabled}
                onClick={() => patch({ [p.id]: !draft[p.id] })}
              >
                {draft[p.id] ? <Glyph name="check" /> : <i className="os-p-hatch wc-perm__hatch" aria-hidden="true" />}
                <span>{p.word}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="wc-access-help os-t-body-small">
          For an agent, grant Propose only. Keep voting and execution with human members.
        </p>
        <button type="button" className="wc-restrict os-t-label" data-testid="wc-propose-only" disabled={disabled || (draft.addPropose && !draft.addVote && !draft.addExecute)}
          onClick={() => patch({ addPropose: true, addVote: false, addExecute: false })}>Set Propose only</button>
      </Field>
    </>
  );
}

export function RemoveForm({ draft, patch, snapshot, nameOf, message, disabled }: { draft: Draft; patch: Patch; snapshot: SquadronSnapshot; nameOf: (key: string) => string; message: string | null; disabled: boolean }) {
  return (
    <Field label={C.removeWho} message={message} testId="wc-remove-field">
      <ul className="wc-members" role="radiogroup" aria-label={C.removeWho} data-testid="wc-remove-list">
        {snapshot.members.map((m) => {
          const on = draft.removeKey === m.key;
          return (
            <li key={m.key}>
              <button
                type="button"
                role="radio"
                aria-checked={on}
                disabled={disabled}
                className={on ? "wc-member is-on" : "wc-member"}
                data-testid={`wc-remove-${m.key}`}
                onClick={() => patch({ removeKey: m.key })}
              >
                <span className="wc-member__mark" aria-hidden="true">{on ? <Glyph name="check" /> : null}</span>
                <span className="wc-member__who">
                  <span className="os-t-label wc-member__name">{nameOf(m.key)}</span>
                  <span className="os-t-mono wc-member__key">{shortKey(m.key)}</span>
                </span>
                {m.kind === "agent" ? <Tag id="agent" /> : null}
                <span className="wc-member__perms os-t-mono-small">
                  {[m.initiate && W.propose, m.vote && W.vote, m.execute && W.execute].filter(Boolean).join(" ")}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </Field>
  );
}

export function ThresholdForm({ draft, patch, snapshot, message, disabled }: { draft: Draft; patch: Patch; snapshot: SquadronSnapshot; message: string | null; disabled: boolean }) {
  const v = voters(snapshot.members);
  const value = draft.threshold ?? snapshot.threshold;
  const set = (n: number) => patch({ threshold: Math.min(v, Math.max(1, n)) });
  return (
    <Field label={C.newThreshold} message={message} testId="wc-threshold-field">
      <div className="wc-step">
        <button type="button" className="wc-step__btn" aria-label={C.less} disabled={disabled || value <= 1} onClick={() => set(value - 1)} data-testid="wc-threshold-less">
          <Glyph name="minus" />
        </button>
        <output className="wc-step__value os-t-display" data-testid="wc-threshold-value" aria-live="polite">
          {C.ofVoters(value, v).replace(" of ", `${NBSP}of${NBSP}`)}
        </output>
        <button type="button" className="wc-step__btn" aria-label={C.more} disabled={disabled || value >= v} onClick={() => set(value + 1)} data-testid="wc-threshold-more">
          <Glyph name="plus" />
        </button>
      </div>
      <p className="wc-math os-t-body-small" data-testid="wc-voting-math">
        {v - value + 1} {v - value === 0 ? "rejection stops" : "rejections stop"} an active proposal.{" "}
        {value === 1 ? "One key can approve alone. " : ""}
        {value === v ? "Losing one voter blocks approval." : `Approval can proceed with ${v - value} ${v - value === 1 ? "voter" : "voters"} offline.`}
      </p>
    </Field>
  );
}

export function TimeLockForm({ draft, patch, snapshot, message, disabled }: { draft: Draft; patch: Patch; snapshot: SquadronSnapshot; message: string | null; disabled: boolean }) {
  const id = useId();
  const chosen = TIME_LOCK_PRESETS.find((s) => String(s) === draft.timeLock.trim());
  return (
    <>
      <Field label={C.newTimeLock} testId="wc-timelock-field">
        <Choice
          wrap
          disabled={disabled}
          value={chosen === undefined ? "" : String(chosen)}
          label={C.newTimeLock}
          testId="wc-timelock-presets"
          onChange={(v) => patch({ timeLock: v })}
          options={TIME_LOCK_PRESETS.map((s) => ({ value: String(s), label: timeLockText(s), testId: `wc-timelock-${s}`, now: s === snapshot.timeLockSec }))}
        />
      </Field>
      <Field label={C.seconds} htmlFor={id} id={`${id}-error`} message={message}>
        <div className={message ? "wc-box has-error" : "wc-box"}>
          <input
            id={id}
            className="wc-input os-t-mono"
            data-testid="wc-timelock-input"
            inputMode="numeric"
            autoComplete="off"
            placeholder={String(snapshot.timeLockSec)}
            value={draft.timeLock}
            disabled={disabled}
            aria-invalid={message ? true : undefined}
            aria-describedby={message ? `${id}-error` : undefined}
            onChange={(e) => patch({ timeLock: e.target.value })}
          />
          <span className="os-t-label wc-unit">s</span>
        </div>
      </Field>
      {/^0{1,10}$/.test(draft.timeLock.trim()) ? (
        <p className="wc-note os-t-caption" data-testid="wc-timelock-zero">
          <Glyph name="bang" />
          {C.noWait}
        </p>
      ) : null}
    </>
  );
}

export function RentForm({ draft, patch, snapshot, message, disabled }: { draft: Draft; patch: Patch; snapshot: SquadronSnapshot; message: string | null; disabled: boolean }) {
  const id = useId();
  const vault0 = snapshot.vaults.find((v) => v.index === 0)?.address ?? null;
  const now: Draft["rent"] = snapshot.rentCollector === null ? "none" : snapshot.rentCollector === vault0 ? "vault0" : "other";
  return (
    <>
      <Field label={C.newRent} testId="wc-rent-field">
        <Choice
          value={draft.rent}
          label={C.newRent}
          testId="wc-rent-choice"
          onChange={(v) => patch({ rent: v })}
          options={[
            { value: "vault0", label: C.vault0, testId: "wc-rent-vault0", now: now === "vault0" },
            { value: "none", label: C.none, testId: "wc-rent-none", now: now === "none" },
            { value: "other", label: C.otherKey, testId: "wc-rent-other", now: now === "other" },
          ]}
        />
      </Field>
      {snapshot.rentCollector !== null && now === "other" ? (
        <p className="wc-note os-t-caption" data-testid="wc-rent-now">
          <KeyText value={snapshot.rentCollector} />
        </p>
      ) : null}
      {draft.rent === "other" ? (
        <Field label={C.newKey} htmlFor={id} message={message} testId="wc-rent-key-field">
          <KeyField id={id} value={draft.rentKey} onChange={(v) => patch({ rentKey: v })} message={message} testId="wc-rent-key" disabled={disabled} />
        </Field>
      ) : message ? (
        <p className="wc-msg os-t-caption" role="alert" data-testid="wc-rent-msg">
          {message}
        </p>
      ) : null}
    </>
  );
}
