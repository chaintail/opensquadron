import { useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import type { Entry } from "./book.ts";
import { STALE } from "./Forms.tsx";

export interface Preview {
  raw: string | null;
  legacy: string | null;
  candidates: Entry[];
  skipped: number;
}

/** An export is data, not permission to change or trust a recipient. Show every new address first. */
export function PreviewSheet({ preview, context, current, busy, error, onClose, onSave }: {
  preview: Preview;
  context: string;
  current: boolean;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (selected: Entry[]) => Promise<void>;
}) {
  const { candidates, skipped, legacy } = preview;
  const [selected, setSelected] = useState(() => new Set(legacy === null ? candidates.map((e) => e.address) : []));
  const all = selected.size === candidates.length;
  const title = legacy === null ? "Review import" : "Review earlier contacts";
  return (
    <Sheet open dismissible={!busy} onClose={onClose} label={title} title={title} testId="ab-preview">
      <p className="os-t-body">{context}</p>
      <p className="os-t-caption">Check each new address. Existing contacts will stay unchanged.</p>
      {legacy !== null && <p className="os-t-caption">Select the contacts to copy. The original list stays on this device.</p>}
      <p className="os-t-label" data-testid="ab-preview-count">
        {candidates.length} new · {skipped} invalid or duplicate
      </p>
      {!current && !busy && <p role="alert" className="ab-msg os-t-caption">{STALE}</p>}
      {error && <p role="alert" className="ab-msg os-t-caption">{error}</p>}
      {candidates.length > 0 && <>
        <Button small disabled={!current || busy} onClick={() => setSelected(new Set(all ? [] : candidates.map((e) => e.address)))}>
          {all ? "Clear selection" : "Select all"}
        </Button>
        <ul className="ab-preview-list">
          {candidates.map((entry) => (
            <li key={entry.address}>
              <label className="ab-preview-item">
                <input type="checkbox" checked={selected.has(entry.address)} disabled={!current || busy}
                  onChange={(event) => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(entry.address);
                    else next.delete(entry.address);
                    setSelected(next);
                  }} />
                <span><bdi className="os-t-label">{entry.label}</bdi><bdi className="ab-full os-t-mono-small">{entry.address}</bdi></span>
              </label>
            </li>
          ))}
        </ul>
      </>}
      <div className="ab-pair">
        <Button onClick={onClose} disabled={busy}>{selected.size === 0 ? "Close" : "Cancel"}</Button>
        {candidates.length > 0 && <Button tone="primary" disabled={!current || busy || !selected.size}
          onClick={() => void onSave(candidates.filter((e) => selected.has(e.address)))} testId="ab-confirm-import">
          {legacy === null ? "Import" : "Copy"} {selected.size}
        </Button>}
      </div>
    </Sheet>
  );
}

export function downloadBook(text: string, filename: string) {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
