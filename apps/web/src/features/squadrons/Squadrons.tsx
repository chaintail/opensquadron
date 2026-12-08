/** S03: the roster of squadrons, and the ways to add one. */
import { useEffect, useMemo, useState } from "react";
import { Button, Sheet, Tag } from "@opensquadron/ui-web";
import { Link, useIdentity, useStickyParams } from "../../app/index.ts";
import { shortAddress } from "../../app/address.ts";
import { useSquadrons } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { useProofSquadron } from "../proof/source.ts";
import { Field, Head, List, Notice, Page, QrCode, RosterSkeleton, StaleBanner } from "../connect/bridge/ui.tsx";
import { AddSheet } from "./AddSheet.tsx";
import { archiveSquadron, addSquadron, confirmPendingSquadron, openSquadron, pendingSquadronOf, renameSquadron, restoreSquadron, roster, seedBook, squadronLink } from "./book.ts";
import { ExtraRow, Row, toRowModel } from "./Rows.tsx";
import type { RowModel } from "./Rows.tsx";
import { classifySquadronsList } from "./state.ts";
import { useBook } from "./useBook.ts";

type Action = { kind: "menu" | "rename" | "qr"; multisig: string } | null;

export function Squadrons() {
  const listing = useSquadrons();
  const { book, change } = useBook();
  const { identity } = useIdentity();
  const sticky = useStickyParams();
  const [adding, setAdding] = useState(false);
  const [action, setAction] = useState<Action>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const proofSquadron = useProofSquadron();

  const listed = listing.data ?? [];
  useEffect(() => {
    if (!listing.isSuccess) return;
    const keys = listing.data.map((i) => i.multisig);
    change((b) => keys.reduce(confirmPendingSquadron, seedBook(b, keys)));
  }, [listing.isSuccess, listing.data, change]);

  const { active, archived } = roster(book, listed.map((i) => i.multisig));
  const byKey = useMemo(() => new Map(listed.map((i) => [i.multisig, i])), [listed]);
  const currentKey = sticky.multisig ?? book.current;
  const open = (multisig: string) => change((b) => openSquadron(b, multisig));
  const menu = (multisig: string) => setAction({ kind: "menu", multisig });
  const confirmPending = (multisig: string) => change((b) => confirmPendingSquadron(b, multisig));

  const renderRow = (multisig: string, isArchived: boolean) => {
    const item = byKey.get(multisig);
    const given = book.names[multisig];
    const common = { current: multisig === currentKey, onOpen: open, onMenu: menu, ...(isArchived ? { archived: true } : {}) };
    if (item) {
      const model: RowModel = toRowModel(item, given);
      return <Row key={multisig} row={model} {...common} />;
    }
    return <ExtraRow key={multisig} multisig={multisig} given={given} pending={pendingSquadronOf(book, multisig)} onConfirmed={confirmPending} {...common} />;
  };

  const nameOf = (multisig: string) => book.names[multisig] ?? byKey.get(multisig)?.name;
  const target = action?.multisig;
  const targetName = target === undefined ? "" : (nameOf(target) ?? shortAddress(target));
  const targetArchived = target !== undefined && archived.includes(target);

  const hasRows = listed.length > 0 || active.length > 0 || archived.length > 0;
  const listState = classifySquadronsList({ isPending: listing.isPending, isError: listing.isError, error: listing.error, hasRows });
  useBehindRecheck(listState.autoRecheck, () => listing.refetch());
  const loading = listState.kind === "loading";
  const failed = listState.kind === "error";
  const empty = listState.kind === "empty";
  const addButton = (
    <Button tone="primary" testId="s03-add" onClick={() => setAdding(true)}>Add squadron</Button>
  );

  const copy = (value: string) => {
    void navigator.clipboard?.writeText(value).then(() => setCopied(true));
  };
  useEffect(() => {
    if (!copied) return undefined;
    const t = setTimeout(() => {
      setCopied(false);
      setAction(null);
    }, 700);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <Page testId="s03">
      <Head title="Squadrons" action={empty ? null : addButton} />

      {listState.kind === "stale" ? (
        <StaleBanner onRetry={() => void listing.refetch()} testId="s03-stale">
          <Tag id="stale" /> Squadrons did not refresh.
        </StaleBanner>
      ) : null}

      {loading ? <RosterSkeleton rows={2} testId="s03-loading" /> : null}

      {failed ? (
        <Notice
          tone="stop"
          testId="s03-error"
          title="Squadrons did not load."
          body="Check your connection, then try again."
          action={<Button onClick={() => void listing.refetch()}>Try again</Button>}
        />
      ) : null}

      {empty ? (
        <Notice
          testId="s03-empty"
          title="No squadrons yet"
          body="Add one by address, QR code or link."
          action={
            <span className="flex flex-wrap gap-2">
              {proofSquadron ? <Link to={`/s/${proofSquadron}`} className="os-btn os-btn--primary" data-testid="s03-open-live">View a live squadron</Link> : null}
              <Button tone={proofSquadron ? "secondary" : "primary"} testId="s03-add" onClick={() => setAdding(true)}>Add squadron</Button>
            </span>
          }
        />
      ) : null}

      {active.length > 0 ? <List label="Squadrons" testId="s03-list">{active.map((k) => renderRow(k, false))}</List> : null}

      {archived.length > 0 ? (
        <section className="ob-group" data-testid="s03-archived">
          <button type="button" className="ob-group-toggle os-t-label" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((o) => !o)} data-testid="s03-archived-toggle">
            <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            Archived
            <span className="os-t-mono-small os-faint">{archived.length}</span>
          </button>
          {archivedOpen ? <List label="Archived">{archived.map((k) => renderRow(k, true))}</List> : null}
        </section>
      ) : null}

      <AddSheet
        open={adding}
        onClose={() => setAdding(false)}
        canDiscover={identity.mode !== "none"}
        listedKeys={[...active, ...archived]}
        nameOf={nameOf}
        onAdd={(multisig) => change((b) => addSquadron(b, multisig))}
      />

      <Sheet open={action?.kind === "menu"} onClose={() => setAction(null)} label={targetName} title={targetName} testId="s03-menu">
        <List label={targetName}>
          {[
            { label: "Rename", testId: "s03-menu-rename", run: () => target !== undefined && setAction({ kind: "rename", multisig: target }) },
            targetArchived
              ? { label: "Restore", testId: "s03-menu-restore", run: () => { if (target !== undefined) change((b) => restoreSquadron(b, target)); setAction(null); } }
              : { label: "Archive", testId: "s03-menu-archive", run: () => { if (target !== undefined) change((b) => archiveSquadron(b, target)); setAction(null); } },
            { label: copied ? "Copied" : "Copy address", testId: "s03-menu-copy", run: () => target !== undefined && copy(target) },
            { label: "Show QR", testId: "s03-menu-qr", run: () => target !== undefined && setAction({ kind: "qr", multisig: target }) },
          ].map((o) => (
            <li key={o.testId}>
              <button type="button" className="ob-row" data-testid={o.testId} onClick={o.run}>
                <span className="os-t-label">{o.label}</span>
              </button>
            </li>
          ))}
        </List>
      </Sheet>

      <Sheet open={action?.kind === "rename"} onClose={() => setAction(null)} label="Rename" title="Rename" testId="s03-rename">
        {action?.kind === "rename" ? (
          <RenameForm
            key={action.multisig}
            initial={book.names[action.multisig] ?? byKey.get(action.multisig)?.name ?? ""}
            onSave={(name) => {
              change((b) => renameSquadron(b, action.multisig, name));
              setAction(null);
            }}
          />
        ) : null}
      </Sheet>

      <Sheet open={action?.kind === "qr"} onClose={() => setAction(null)} label="Show QR" title={targetName} testId="s03-qr-sheet">
        {action?.kind === "qr" ? (
          <div className="ob-sheet">
            <QrCode value={squadronLink(window.location.origin, action.multisig)} label="Show QR" testId="s03-qr" />
            <p className="os-t-body os-muted" style={{ margin: 0, textAlign: "center" }}>Scan this with your phone to open the squadron there.</p>
          </div>
        ) : null}
      </Sheet>
    </Page>
  );
}

function RenameForm({ initial, onSave }: { initial: string; onSave: (name: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <form
      className="ob-sheet"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(value);
      }}
    >
      <Field label="Name" inputProps={{ value, onChange: (e) => setValue(e.target.value), autoFocus: true, maxLength: 40, "aria-label": "Name" }} testId="s03-rename-input" />
      <Button tone="primary" wide type="submit" testId="s03-rename-save">Save</Button>
    </form>
  );
}
