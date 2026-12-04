/**
 * The address book: add a key under a label, rename or remove it, export the list and import one.
 * The list lives on this device (store.ts); nothing here reads a server. A label never replaces the
 * key: every row shows the whole address.
 */
import { useId, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { Button, IconButton, KitStyles, Sheet } from "@opensquadron/ui-web";
import "./addressbook.css";
import { addEntry, LABEL_MAX, mergeBook, removeEntry, renameEntry, serializeBook } from "./book.ts";
import type { Entry, Problem } from "./book.ts";
import { useAddressBook } from "./store.ts";
import { WORDS } from "./words.ts";

function problemText(p: Problem): string {
  switch (p.kind) {
    case "labelEmpty": return WORDS.labelEmpty;
    case "labelLong": return WORDS.labelLong(LABEL_MAX);
    case "badAddress": return WORDS.badAddress;
    case "addressTaken": return WORDS.addressTaken(p.label);
    case "labelTaken": return WORDS.labelTaken;
  }
}

/** The field a problem belongs under. */
const fieldOf = (p: Problem): "label" | "address" => (p.kind === "labelEmpty" || p.kind === "labelLong" || p.kind === "labelTaken" ? "label" : "address");

function Field({ label, htmlFor, message, id, children }: { label: string; htmlFor: string; message?: string | undefined; id: string; children: React.ReactNode }) {
  return (
    <div className="ab-field">
      <label className="os-t-placard ab-label" htmlFor={htmlFor}>{label}</label>
      {children}
      {message ? <p className="ab-msg os-t-caption" id={id} role="alert">{message}</p> : null}
    </div>
  );
}

function CopyButton({ address }: { address: string }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      glyph={done ? "check" : "copy"}
      label={done ? WORDS.copied : WORDS.copy}
      onClick={() => {
        void navigator.clipboard.writeText(address).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        }, () => undefined);
      }}
      data-testid="ab-copy"
    />
  );
}

function AddForm({ entries, onAdd }: { entries: readonly Entry[]; onAdd: (next: Entry[]) => void }) {
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const labelId = useId();
  const addressId = useId();
  const labelMsg = useId();
  const addressMsg = useId();

  const submit = () => {
    const made = addEntry(entries, { label, address });
    if (!made.ok) {
      setProblem(made.problem);
      return;
    }
    setProblem(null);
    setLabel("");
    setAddress("");
    onAdd(made.entries);
  };
  const paste = async () => {
    try {
      setAddress((await navigator.clipboard.readText()).replace(/\s+/g, ""));
      setProblem(null);
    } catch {
      // The browser refused clipboard access; the field stays as it was.
    }
  };
  const labelProblem = problem && fieldOf(problem) === "label" ? problemText(problem) : undefined;
  const addressProblem = problem && fieldOf(problem) === "address" ? problemText(problem) : undefined;

  return (
    <form className="ab-add os-card" aria-label={WORDS.add} onSubmit={(e) => { e.preventDefault(); submit(); }} data-testid="ab-add">
      <Field label={WORDS.label} htmlFor={labelId} message={labelProblem} id={labelMsg}>
        <div className={`ab-box${labelProblem ? " has-error" : ""}`}>
          <input
            id={labelId}
            className="ab-input os-t-body"
            data-testid="ab-label"
            value={label}
            maxLength={LABEL_MAX}
            placeholder={WORDS.placeholderLabel}
            autoComplete="off"
            aria-invalid={labelProblem ? true : undefined}
            aria-describedby={labelProblem ? labelMsg : undefined}
            onChange={(e: ChangeEvent<HTMLInputElement>) => { setLabel(e.target.value); setProblem(null); }}
          />
        </div>
      </Field>
      <Field label={WORDS.address} htmlFor={addressId} message={addressProblem} id={addressMsg}>
        <div className={`ab-box ab-box--top${addressProblem ? " has-error" : ""}`}>
          <textarea
            id={addressId}
            className="ab-input ab-address os-t-mono"
            data-testid="ab-address"
            rows={2}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            value={address}
            aria-invalid={addressProblem ? true : undefined}
            aria-describedby={addressProblem ? addressMsg : undefined}
            onChange={(e) => { setAddress(e.target.value.replace(/\s+/g, "")); setProblem(null); }}
          />
          <Button small onClick={() => void paste()} testId="ab-paste">{WORDS.paste}</Button>
        </div>
      </Field>
      <Button tone="primary" wide type="submit" testId="ab-submit">{WORDS.add}</Button>
    </form>
  );
}

function EditSheet({ entry, entries, onClose, onSave, onRemove }: { entry: Entry | null; entries: readonly Entry[]; onClose: () => void; onSave: (next: Entry[]) => void; onRemove: (entry: Entry) => void }) {
  const [last, setLast] = useState<Entry | null>(entry);
  if (entry && entry !== last) setLast(entry);
  const shown = entry ?? last;
  const [label, setLabel] = useState(shown?.label ?? "");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [seen, setSeen] = useState<Entry | null>(shown);
  if (shown !== seen) {
    setSeen(shown);
    setLabel(shown?.label ?? "");
    setProblem(null);
  }
  const labelId = useId();
  const msgId = useId();
  const message = problem ? problemText(problem) : undefined;
  return (
    <Sheet open={entry !== null} onClose={onClose} label={WORDS.edit} title={WORDS.edit} testId="ab-edit">
      {shown ? (
        <form
          className="ab-edit"
          onSubmit={(e) => {
            e.preventDefault();
            const made = renameEntry(entries, shown.address, label);
            if (!made.ok) setProblem(made.problem);
            else onSave(made.entries);
          }}
        >
          <Field label={WORDS.label} htmlFor={labelId} message={message} id={msgId}>
            <div className={`ab-box${message ? " has-error" : ""}`}>
              <input id={labelId} className="ab-input os-t-body" data-testid="ab-edit-label" value={label} maxLength={LABEL_MAX} autoComplete="off" aria-invalid={message ? true : undefined} aria-describedby={message ? msgId : undefined} onChange={(e) => { setLabel(e.target.value); setProblem(null); }} />
            </div>
          </Field>
          <div className="ab-field">
            <span className="os-t-placard ab-label">{WORDS.address}</span>
            <p className="ab-full os-t-mono" data-testid="ab-edit-address">{shown.address}</p>
          </div>
          <div className="ab-pair">
            <Button onClick={() => onRemove(shown)} testId="ab-remove">{WORDS.remove}</Button>
            <Button tone="primary" type="submit" testId="ab-save">{WORDS.save}</Button>
          </div>
        </form>
      ) : null}
    </Sheet>
  );
}

export function AddressBook() {
  const { book, save, reread } = useAddressBook();
  const entries = book.state === "ready" ? book.entries : [];
  const [editing, setEditing] = useState<Entry | null>(null);
  const [undo, setUndo] = useState<{ entry: Entry } | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "stop"; text: string; fix?: string } | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);

  const keep = (next: Entry[]): boolean => {
    if (save(next)) {
      setNote(null);
      return true;
    }
    setNote({ tone: "stop", text: WORDS.notKept, fix: WORDS.notKeptFix });
    return false;
  };

  const download = () => {
    const blob = new Blob([serializeBook(entries)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "address-book.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    const merged = mergeBook(entries, await file.text());
    if (!merged) {
      setNote({ tone: "stop", text: WORDS.importBad, fix: WORDS.importBadFix });
      return;
    }
    if (keep(merged.entries)) setNote({ tone: "ok", text: WORDS.imported(merged.added, merged.skipped) });
  };

  const ready = book.state === "ready";
  return (
    <div className="ab" data-testid="ab" data-state={book.state === "ready" ? (entries.length === 0 ? "empty" : "ready") : "error"}>
      <KitStyles />
      <header className="ab-head">
        <h1 className="os-t-title ab-title">{WORDS.title}</h1>
        <div className="ab-headtools">
          <Button small disabled={!ready || entries.length === 0} onClick={download} testId="ab-export">{WORDS.export}</Button>
          <Button small disabled={!ready} onClick={() => picker.current?.click()} testId="ab-import">{WORDS.import}</Button>
          <input
            ref={picker}
            type="file"
            accept="application/json,.json"
            hidden
            data-testid="ab-file"
            onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ""; }}
          />
        </div>
      </header>

      {book.state === "unreadable" || book.state === "blocked" ? (
        <div className="ab-note ab-note--stop" role="alert" data-testid="ab-error">
          <p className="os-t-label">{book.state === "blocked" ? WORDS.blocked : WORDS.unreadable}</p>
          <p className="os-t-caption">{book.state === "blocked" ? WORDS.blockedFix : WORDS.unreadableFix}</p>
          <Button small onClick={reread} testId="ab-retry">{WORDS.tryAgain}</Button>
        </div>
      ) : null}

      {note ? (
        <div className={`ab-note${note.tone === "stop" ? " ab-note--stop" : ""}`} role={note.tone === "stop" ? "alert" : "status"} data-testid="ab-note">
          <p className="os-t-label">{note.text}</p>
          {note.fix ? <p className="os-t-caption">{note.fix}</p> : null}
        </div>
      ) : null}
      {undo ? (
        <div className="ab-note ab-note--row" role="status" data-testid="ab-undo">
          <p className="os-t-label">{WORDS.removed(undo.entry.label)}</p>
          <Button small onClick={() => { const back = addEntry(entries, undo.entry); if (back.ok && keep(back.entries)) setUndo(null); }} testId="ab-undo-button">{WORDS.undo}</Button>
        </div>
      ) : null}

      {ready ? <AddForm entries={entries} onAdd={(next) => { if (keep(next)) setUndo(null); }} /> : null}

      {ready && entries.length === 0 ? (
        <div className="ab-note" role="status" data-testid="ab-empty">
          <p className="os-t-label">{WORDS.emptyTitle}</p>
          <p className="os-t-caption">{WORDS.emptyFix}</p>
        </div>
      ) : null}

      {ready && entries.length > 0 ? (
        <ul className="ab-list os-card" data-testid="ab-list" aria-label={WORDS.title}>
          {entries.map((e) => (
            <li key={e.address} className="ab-row" data-testid="ab-row">
              <button type="button" className="ab-open os-press" onClick={() => setEditing(e)} aria-label={`${WORDS.edit} ${e.label}`}>
                <span className="os-t-label ab-name">{e.label}</span>
                <span className="os-t-mono-small ab-key">{e.address}</span>
              </button>
              <CopyButton address={e.address} />
            </li>
          ))}
        </ul>
      ) : null}

      <EditSheet
        entry={editing}
        entries={entries}
        onClose={() => setEditing(null)}
        onSave={(next) => { if (keep(next)) setEditing(null); }}
        onRemove={(entry) => { if (keep(removeEntry(entries, entry.address))) { setUndo({ entry }); setEditing(null); } }}
      />
    </div>
  );
}
