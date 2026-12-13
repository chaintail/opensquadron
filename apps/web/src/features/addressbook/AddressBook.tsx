import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton, KitStyles, shortKey } from "@opensquadron/ui-web";
import { isAddress, Link, useStickyParams } from "../../app/index.ts";
import { useVaultReturn } from "../assets/vaultReturn.ts";
import { useSquadron } from "../../data/api/index.ts";
import { MAX_FILE_BYTES, mergeBook, searchEntries, serializeBook } from "./book.ts";
import type { Entry } from "./book.ts";
import { AddForm, EditSheet, STALE } from "./Forms.tsx";
import type { EditMode } from "./Forms.tsx";
import { downloadBook, PreviewSheet } from "./Preview.tsx";
import type { Preview } from "./Preview.tsx";
import { useAddressBook, useEarlierBook } from "./store.ts";
import { WORDS } from "./words.ts";
import "./addressbook.css";

interface Notice {
  tone: "ok" | "stop";
  text: string;
  fix?: string;
}

function CopyButton({ entry, fallback }: { entry: Entry; fallback: () => void }) {
  const [done, setDone] = useState(false);
  const run = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => () => { run.current++; clearTimeout(timer.current); }, []);
  async function copy() {
    const mine = ++run.current;
    try {
      await navigator.clipboard.writeText(entry.address);
      if (mine !== run.current) return;
      setDone(true);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setDone(false), 1800);
    } catch {
      if (mine === run.current) fallback();
    }
  }
  return <IconButton glyph={done ? "check" : "copy"} label={`${done ? WORDS.copied : WORDS.copy} · ${entry.label}`}
    onClick={() => void copy()} data-testid="ab-copy" />;
}

export function AddressBook() {
  const store = useAddressBook();
  // Changing the network or identity also closes previews and discards stale form callbacks.
  return <Directory key={store.scope} {...store} />;
}

function Directory({ book, save, reread, scope, identity, network }: ReturnType<typeof useAddressBook>) {
  const legacy = useEarlierBook();
  const ready = book.state === "ready";
  const entries = ready ? book.entries : [];
  const raw = ready ? book.raw : null;
  const owner = identity.mode === "none" ? "Signed out" : `${identity.mode === "watch" ? "Watching" : "Wallet"} ${shortKey(identity.key)}`;
  const context = `${network === "devnet" ? "Devnet" : "Mainnet"} · ${owner}`;
  const [search, setSearch] = useState("");
  const matches = useMemo(() => searchEntries(entries, search), [entries, search]);
  const [editing, setEditing] = useState<{ entry: Entry; raw: string | null } | null>(null);
  const [undo, setUndo] = useState<{ text: string; entries: Entry[]; expected: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [manual, setManual] = useState<Entry | null>(null);
  const [note, setNote] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const lock = useRef(false);
  const serial = useRef(0);
  const version = useRef(raw);
  const fallback = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; serial.current++; };
  }, []);
  useLayoutEffect(() => { version.current = raw; }, [raw]);
  useLayoutEffect(() => { if (manual) { fallback.current?.focus(); fallback.current?.select(); } }, [manual]);

  // Only an active, listed squadron and a connected proposer can offer a vault-specific Send link.
  const { multisig = "" } = useStickyParams();
  const squadron = useSquadron({ multisig }, { enabled: isAddress(multisig) && identity.mode === "wallet" });
  const maySend = identity.mode === "wallet" && isAddress(multisig) && !squadron.isError && squadron.fetchStatus !== "paused" &&
    squadron.data?.multisig === multisig && squadron.data.members.some((m) => m.key === identity.key && m.initiate);
  const vaults = maySend ? squadron.data!.vaults : [];
  const source = useVaultReturn("osBookVault", scope + ":" + multisig, vaults);
  const vault = source.selected === undefined ? vaults[0] : vaults.find(v => v.index === source.selected);

  async function keep(next: Entry[]): Promise<boolean> {
    if (lock.current || !ready) return false;
    lock.current = true;
    setBusy(true);
    setNote(null);
    const result = await save(next);
    if (!mounted.current) return false;
    lock.current = false;
    setBusy(false);
    if (result === "saved") {
      setSearch("");
      setManual(null);
      setUndo(null);
      return true;
    }
    setNote(result === "conflict" ? { tone: "stop", text: "The list changed. Check the current contacts and try again." }
      : { tone: "stop", text: WORDS.notKept, fix: WORDS.notKeptFix });
    return false;
  }

  async function edit(next: Entry[], mode: EditMode) {
    if (!editing || editing.raw !== raw || !await keep(next)) return false;
    const label = editing.entry.label;
    setUndo({ entries, expected: serializeBook(next), text: mode === "remove" ? WORDS.removed(label)
      : mode === "replace" ? `Updated the address for ${label}.` : `Renamed ${label}.` });
    setEditing(null);
    return true;
  }

  function download(text: string, filename = "address-book.json") {
    setNote(null);
    try {
      downloadBook(text, filename);
    } catch {
      setNote({ tone: "stop", text: "Couldn’t download the list. Allow downloads and try again." });
    }
  }

  async function review(file: File | null) {
    if (!ready || busy || (!file && !legacy)) return;
    const mine = ++serial.current;
    setNote(null);
    setReading(true);
    try {
      if (file && file.size > MAX_FILE_BYTES) {
        setNote({ tone: "stop", text: "File too large. Choose a JSON file up to 512 KB." });
        return;
      }
      const text = file ? await file.text() : legacy!;
      if (mine !== serial.current) return;
      if (version.current !== raw) {
        setNote({ tone: "stop", text: "The list changed. Open the file again to review the latest contacts." });
        return;
      }
      const merged = mergeBook(entries, text);
      if (!merged) {
        setNote({ tone: "stop", text: file ? WORDS.importBad : "Earlier contacts could not be read.", fix: WORDS.importBadFix });
        return;
      }
      const saved = new Set(entries.map((entry) => entry.address));
      setPreview({ raw, legacy: file ? null : text, candidates: merged.entries.filter((e) => !saved.has(e.address)), skipped: merged.skipped });
    } catch {
      if (mine === serial.current) setNote({ tone: "stop", text: "Couldn’t open this file. Choose it again." });
    } finally {
      if (mine === serial.current) setReading(false);
    }
  }

  const currentPreview = !!preview && preview.raw === raw && (preview.legacy === null || preview.legacy === legacy);
  async function commitImport(selected: Entry[]) {
    if (!currentPreview || !preview || !selected.length) return;
    const merged = mergeBook(entries, serializeBook(selected));
    if (!merged || merged.skipped > 0) {
      setNote({ tone: "stop", text: STALE });
      return;
    }
    if (await keep(merged.entries)) {
      setUndo({ text: WORDS.imported(merged.added, preview.skipped), entries, expected: serializeBook(merged.entries) });
      setPreview(null);
    }
  }

  const error = note?.tone === "stop" ? [note.text, note.fix].filter(Boolean).join(" ") : "";
  return (
    <div className="ab" data-testid="ab" data-state={ready ? entries.length ? "ready" : "empty" : "error"}>
      <KitStyles />
      <header className="ab-head">
        <div>
          <h2 className="os-t-label ab-title" data-testid="ab-scope">{context}</h2>
          {identity.mode === "none" ? <p className="os-t-caption">This list is shared while signed out on this browser.</p> :
            <details className="ab-owner os-t-caption">
              <summary>Saved in this browser for this address and network</summary>
              <bdi className="ab-full os-t-mono-small">{identity.key}</bdi>
            </details>}
        </div>
        <div className="ab-headtools">
          <Button small disabled={!ready || busy || !entries.length} onClick={() => download(serializeBook(entries))} testId="ab-export">{WORDS.export}</Button>
          <Button small disabled={!ready || busy || reading} onClick={() => picker.current?.click()} testId="ab-import">{reading ? "Reading…" : WORDS.import}</Button>
          <input ref={picker} type="file" accept="application/json,.json" hidden data-testid="ab-file"
            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void review(file); }} />
        </div>
      </header>

      {!ready && <div className="ab-note ab-note--stop" role="alert" data-testid="ab-error">
        <p className="os-t-label">{book.state === "blocked" ? WORDS.blocked : WORDS.unreadable}</p>
        <p className="os-t-caption">{book.state === "blocked" ? WORDS.blockedFix : WORDS.unreadableFix}</p>
        {book.state === "unreadable" && <Button small onClick={() => download(book.raw, "address-book-original.json")} testId="ab-raw">Save original</Button>}
        <Button small onClick={reread} testId="ab-retry">{WORDS.tryAgain}</Button>
      </div>}
      {ready && legacy && <div className="ab-note ab-note--row" data-testid="ab-earlier">
        <div>
          <p className="os-t-label">Earlier contacts on this device</p>
          <p className="os-t-caption">This list was shared across wallets and networks. Review it before copying contacts.</p>
        </div>
        <Button small disabled={busy || reading} onClick={() => void review(null)} testId="ab-review-earlier">Preview</Button>
        {error && <Button small onClick={() => download(legacy, "earlier-contacts.json")}>Save original</Button>}
      </div>}
      {note && !(preview || editing) && <div className={`ab-note${note.tone === "stop" ? " ab-note--stop" : ""}`}
        role={note.tone === "stop" ? "alert" : "status"} data-testid="ab-note">
        <p className="os-t-label">{note.text}</p>
        {note.fix && <p className="os-t-caption">{note.fix}</p>}
      </div>}
      {ready && undo && undo.expected === raw && <div className="ab-note ab-note--row" role="status" data-testid="ab-undo">
        <p className="os-t-label" data-testid="ab-change">{undo.text}</p>
        <Button small disabled={busy} onClick={() => void keep(undo.entries)} testId="ab-undo-button">{WORDS.undo}</Button>
      </div>}
      {manual && ready && entries.some((entry) => entry.address === manual.address) && <div className="ab-note" data-testid="ab-copy-fallback">
        <p role="status" className="os-t-caption">Clipboard unavailable. Copy this address manually.</p>
        <textarea ref={fallback} className="ab-box ab-address os-t-mono-small" aria-label="Address to copy" readOnly value={manual.address} />
        <Button small onClick={() => setManual(null)}>Done</Button>
      </div>}

      {ready && <div className="ab-workspace">
        <AddForm entries={entries} busy={busy || reading} onAdd={async (next) => {
          if (!await keep(next)) return false;
          setNote({ tone: "ok", text: "Contact saved." });
          return true;
        }} />
        <section className="ab-contacts" aria-label="Contacts">
          {entries.length === 0 ? (
            <div className="ab-note" role="status" data-testid="ab-empty">
              <p className="os-t-label">{WORDS.emptyTitle}</p>
              <p className="os-t-caption">{WORDS.emptyFix}</p>
            </div>
          ) : <>
            <div className="ab-box">
              <input className="ab-input os-t-body" type="search" aria-label="Find a contact" placeholder="Search by name or address"
                value={search} onChange={(e) => setSearch(e.target.value)} autoComplete="off" spellCheck={false} data-testid="ab-search" />
              <span className="ab-count os-t-caption" role="status">{search ? `${matches.length} of ` : ""}{entries.length}</span>
            </div>
            {vaults.length > 0 && <label className="ab-source os-t-caption">
              Send from {shortKey(multisig)}
              <select aria-label="Source vault" value={vault?.index ?? ""} className="ab-vault os-t-label" data-testid="ab-vault"
                onChange={(e) => source.choose(Number(e.target.value))}>
                {!vault && <option disabled value="">Choose a vault</option>}
                {vaults.map((v) => <option key={v.index} value={v.index}>Vault {v.index}</option>)}
              </select>
            </label>}
            {vaults.length > 0 && !vault ? <p className="ab-note os-t-caption" role="alert" data-testid="ab-select-source">
              Confirm the source vault before sending from this account.
            </p> : null}
            {matches.length === 0 ? <div className="ab-note ab-note--row" role="status">
              <p>No matching contacts.</p>
              <Button small onClick={() => setSearch("")}>Clear search</Button>
            </div> : <ul className="ab-list os-card" data-testid="ab-list" aria-label={WORDS.title}>
              {matches.map((e) => <li key={e.address} className="ab-row" data-testid="ab-row">
                <button type="button" className="ab-open os-press" disabled={busy || reading}
                  onClick={() => { setNote(null); setEditing({ entry: e, raw }); }} aria-label={`${WORDS.edit} ${e.label}`}>
                  <bdi className="os-t-label ab-name">{e.label}</bdi>
                  <span className="os-t-mono-small ab-key">{e.address}</span>
                </button>
                <CopyButton entry={e} fallback={() => setManual(e)} />
                {vault && e.address !== vault.address && e.address !== multisig && <Link
                  to={`/s/${encodeURIComponent(multisig)}/send?vault=${vault.index}&recipient=${encodeURIComponent(e.address)}`}
                  onClick={event => {
                    // Pin even a first-use default before following the link.
                    if (source.selected === undefined && !source.choose(vault.index)) event.preventDefault();
                  }}
                  className="ab-send os-t-label" aria-label={`Send to ${e.label}`} data-testid="ab-send">Send</Link>}
              </li>)}
            </ul>}
          </>}
        </section>
      </div>}
      {ready && editing && <EditSheet entry={editing.entry} entries={entries} current={editing.raw === raw} error={error} busy={busy}
        onClose={() => { setEditing(null); setNote(null); }} onSave={edit} />}
      {ready && preview && <PreviewSheet preview={preview} context={context} current={currentPreview} error={error} busy={busy}
        onClose={() => { setPreview(null); setNote(null); }} onSave={commitImport} />}
    </div>
  );
}
