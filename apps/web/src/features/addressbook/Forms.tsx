import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { addEntry, LABEL_MAX, MAX_CONTACTS, removeEntry, renameEntry } from "./book.ts";
import type { Entry, Problem } from "./book.ts";
import { WORDS } from "./words.ts";

export const STALE = "Contacts changed in another tab. Close this review and check the current list.";

function problemText(p: Problem): string {
  switch (p.kind) {
    case "labelEmpty": return WORDS.labelEmpty;
    case "labelLong": return WORDS.labelLong(LABEL_MAX);
    case "labelHidden": return "Remove hidden characters from the label.";
    case "badAddress": return WORDS.badAddress;
    case "addressTaken": return WORDS.addressTaken(p.label);
    case "labelTaken": return WORDS.labelTaken;
    case "limit": return `This book holds up to ${MAX_CONTACTS} contacts.`;
    case "missing": return STALE;
  }
}

function Field({ label, id, message, children }: { label: string; id: string; message?: string; children: ReactNode }) {
  return (
    <div className="ab-field">
      <label className="os-t-caption ab-label" htmlFor={id}>{label}</label>
      <div className={`ab-box${message ? " has-error" : ""}`}>{children}</div>
      {message && <p className="ab-msg os-t-caption" id={id + "-message"} role="alert">{message}</p>}
    </div>
  );
}

export function AddForm({ entries, busy, onAdd }: {
  entries: readonly Entry[];
  busy: boolean;
  onAdd: (entries: Entry[]) => Promise<boolean>;
}) {
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [denied, setDenied] = useState(false);
  const [reading, setReading] = useState(false);
  const labelId = useId();
  const addressId = useId();
  const labelField = useRef<HTMLInputElement>(null);
  const addressField = useRef<HTMLTextAreaElement>(null);
  const serial = useRef(0);
  useLayoutEffect(() => () => { serial.current++; }, []);

  async function submit() {
    if (busy || reading || denied) return;
    const made = addEntry(entries, { label, address });
    if (!made.ok) {
      setProblem(made.problem);
      (made.problem.kind.startsWith("label") ? labelField : addressField).current?.focus();
      return;
    }
    serial.current++;
    if (await onAdd(made.entries)) {
      setProblem(null);
      setLabel("");
      setAddress("");
      setDenied(false);
      labelField.current?.focus();
    }
  }

  async function paste() {
    const mine = ++serial.current;
    setReading(true);
    setDenied(false);
    try {
      const value = await navigator.clipboard.readText();
      if (mine !== serial.current) return;
      setAddress(value.trim());
      setProblem(null);
    } catch {
      if (mine === serial.current) {
        setDenied(true);
        addressField.current?.focus();
      }
    } finally {
      if (mine === serial.current) setReading(false);
    }
  }

  const labelProblem = problem?.kind.startsWith("label") ? problemText(problem) : undefined;
  const addressProblem = denied ? "Paste the address directly in this field." : problem && !labelProblem ? problemText(problem) : undefined;
  return (
    <form className="ab-add os-card" aria-label="Add contact" onSubmit={(e) => { e.preventDefault(); void submit(); }} data-testid="ab-add">
      <h2 className="os-t-label">New contact</h2>
      <Field label={WORDS.label} id={labelId} message={labelProblem}>
        <input id={labelId} ref={labelField} className="ab-input os-t-body" data-testid="ab-label" disabled={busy}
          value={label} placeholder={WORDS.placeholderLabel} autoComplete="off" aria-invalid={!!labelProblem}
          aria-describedby={labelProblem ? labelId + "-message" : undefined}
          onChange={(e) => { setLabel(e.target.value); setProblem(null); }} />
      </Field>
      <Field label={WORDS.address} id={addressId} message={addressProblem}>
        <textarea id={addressId} ref={addressField} className="ab-input ab-address os-t-mono-small" data-testid="ab-address"
          rows={3} autoCorrect="off" spellCheck={false} autoCapitalize="off" autoComplete="off" disabled={busy}
          placeholder="Solana address" value={address} aria-invalid={!!addressProblem} aria-describedby={addressProblem ? addressId + "-message" : undefined}
          onChange={(e) => {
            serial.current++;
            setReading(false);
            setAddress(e.target.value);
            setProblem(null);
            setDenied(false);
          }} />
        <Button small disabled={busy} onClick={() => void paste()} testId="ab-paste">{WORDS.paste}</Button>
      </Field>
      <Button tone="primary" wide type="submit" disabled={busy || reading || denied} testId="ab-submit">Add contact</Button>
    </form>
  );
}

export type EditMode = "rename" | "remove" | "replace";
export function EditSheet({ entry, entries, current, busy, error, onClose, onSave }: {
  entry: Entry;
  entries: readonly Entry[];
  current: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (next: Entry[], mode: EditMode) => Promise<boolean>;
}) {
  const [label, setLabel] = useState(entry.label);
  const [replacement, setReplacement] = useState("");
  const [mode, setMode] = useState<EditMode>("rename");
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState("");
  const labelId = useId();
  const targetId = useId();
  const focus = useRef<HTMLDivElement>(null);
  const title = mode === "remove" ? "Remove contact?" : mode === "replace" ? "Change address" : "Edit contact";
  const disabled = busy || !current;

  function change(next: EditMode) {
    setMode(next);
    setConfirming(false);
    setMessage("");
  }
  useLayoutEffect(() => { focus.current?.focus(); }, [mode, confirming]);
  function submit() {
    if (disabled) return;
    if (mode === "remove") {
      void onSave(removeEntry(entries, entry.address), mode);
      return;
    }
    if (mode === "replace" && replacement.trim() === entry.address) {
      setMessage("Enter a different address.");
      return;
    }
    const made = mode === "rename" ? renameEntry(entries, entry.address, label)
      : addEntry(removeEntry(entries, entry.address), { address: replacement, label: entry.label });
    if (!made.ok) return setMessage(problemText(made.problem));
    if (mode === "replace" && !confirming) {
      setConfirming(true);
      return;
    }
    void onSave(made.entries, mode);
  }

  return (
    <Sheet open dismissible={!busy} onClose={onClose} label={title} title={title} testId="ab-edit">
      <form className="ab-edit" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div tabIndex={-1} ref={focus} className="ab-field">
          <span className="os-t-caption ab-label">{mode === "replace" ? "Current address" : entry.label}</span>
          <bdi className="ab-full os-t-mono-small" data-testid="ab-edit-address">{entry.address}</bdi>
        </div>
        {!current && !busy && <p role="alert" className="ab-msg os-t-caption">{STALE}</p>}
        {error && <p role="alert" className="ab-msg os-t-caption">{error}</p>}
        {mode === "rename" && <>
          <Field label={WORDS.label} id={labelId} message={message}>
            <input id={labelId} className="ab-input os-t-body" data-testid="ab-edit-label" value={label}
              disabled={disabled} autoComplete="off" aria-invalid={!!message} aria-describedby={message ? labelId + "-message" : undefined}
              onChange={(e) => { setLabel(e.target.value); setMessage(""); }} />
          </Field>
          <Button type="submit" tone="primary" wide disabled={disabled || label === entry.label} testId="ab-save">{WORDS.save}</Button>
          <div className="ab-pair">
            <Button disabled={disabled} onClick={() => change("replace")} testId="ab-replace">Change address</Button>
            <Button disabled={disabled} onClick={() => change("remove")} testId="ab-remove">{WORDS.remove}</Button>
          </div>
        </>}
        {mode === "remove" && <>
          <p className="os-t-body">Remove <bdi>{entry.label}</bdi> from this list? Existing proposals stay unchanged.</p>
          <div className="ab-pair">
            <Button disabled={busy} onClick={() => change("rename")}>Keep contact</Button>
            <Button disabled={disabled} type="submit" testId="ab-confirm-remove">Remove contact</Button>
          </div>
        </>}
        {mode === "replace" && <>
          {confirming ? <div className="ab-field" data-testid="ab-confirm-target">
            <p className="os-t-body">Future transfers to <bdi>{entry.label}</bdi> will use this new address. Verify it independently.</p>
            <bdi className="ab-full os-t-mono-small">{replacement.trim()}</bdi>
          </div> : <Field label={`New address for ${entry.label}`} id={targetId} message={message}>
            <textarea id={targetId} className="ab-input ab-address os-t-mono-small" data-testid="ab-new-address" value={replacement}
              disabled={disabled} rows={3} spellCheck={false} autoCapitalize="off" autoComplete="off" autoCorrect="off"
              aria-invalid={!!message} aria-describedby={message ? targetId + "-message" : undefined}
              onChange={(e) => { setReplacement(e.target.value); setMessage(""); }} />
          </Field>}
          <div className="ab-pair">
            <Button disabled={busy} onClick={() => change(confirming ? "replace" : "rename")}>Back</Button>
            <Button disabled={disabled} tone="primary" type="submit" testId={confirming ? "ab-confirm-replace" : "ab-review-replace"}>
              {confirming ? "Replace address" : "Review change"}
            </Button>
          </div>
        </>}
      </form>
    </Sheet>
  );
}
