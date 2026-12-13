/** S03: the roster of squadrons, and the ways to add one. */
import { useEffect, useMemo, useState } from "react";
import { Button, Glyph, Sheet, Tag } from "@opensquadron/ui-web";
import { Link, ReadErrorText, readFailure, useIdentity, useStickyParams } from "../../app/index.ts";
import { shortAddress } from "../../app/address.ts";
import { DiscoveryCoverage, useKeySquadrons } from "./DiscoveryCoverage.tsx";
import { useBehindRecheck } from "../../data/live/useBehindRecheck.ts";
import { ReadIssue } from "./ReadIssue.tsx";
import { Field, Head, Line, List, MoreButton, Page, QrCode, RosterSkeleton, StaleBanner } from "../connect/bridge/ui.tsx";
import { AddSheet } from "./AddSheet.tsx";
import { archiveSquadron, addSquadron, confirmPendingSquadron, openSquadron, pendingSquadronOf, renameSquadron, restoreSquadron, roster, squadronLink } from "./book.ts";
import { ExtraRow, Row, toRowModel } from "./Rows.tsx";
import { SavedCreation } from "./SavedCreation.tsx";
import { EarlierSquadrons } from "./EarlierSquadrons.tsx";
import { UnavailableSquadrons } from "./UnavailableSquadrons.tsx";
import type { RowModel } from "./Rows.tsx";
import { classifySquadronsList } from "./state.ts";
import { useBook } from "./useBook.ts";

type Action = { kind: "menu" | "rename" | "qr"; multisig: string } | null;

export function Squadrons() {
  const listing = useKeySquadrons();
  const { book, change, persistent, network } = useBook();
  const networkName = network === "mainnet-beta" ? "Mainnet" : "Devnet";
  const { identity } = useIdentity();
  const sticky = useStickyParams();
  const [adding, setAdding] = useState(false);
  const [action, setAction] = useState<Action>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState<string | null>(null);
  const failure = readFailure(listing);

  const listed = listing.data ?? [];
  useEffect(() => {
    if (!listing.isSuccess || !listing.data) return;
    // Discovery is scoped to this key. Only an explicit choice saves an address to the device.
    const confirmed = listing.data.filter((item) => book.pending?.[item.multisig]);
    if (confirmed.length) change((b) => confirmed.reduce((updated, item) => confirmPendingSquadron(updated, item.multisig), b));
  }, [listing.isSuccess, listing.data, change, book.pending]);

  const { active, archived } = roster(book, [...listed.map((i) => i.multisig), ...listing.unavailable]);
  // An unavailable saved address must not also render as a second, seemingly healthy ExtraRow.
  const missing = new Set(listing.unavailable);
  const visible = active.filter(key => !missing.has(key));
  const visibleArchived = archived.filter(key => !missing.has(key));
  const byKey = useMemo(() => new Map(listed.map((i) => [i.multisig, i])), [listed]);
  const currentKey = sticky.multisig ?? book.current;
  const open = (multisig: string) => change((b) => openSquadron(b.added.includes(multisig) ? b : addSquadron(b, multisig), multisig));
  const menu = (multisig: string) => {
    setCopied(null);
    setCopyFailed(null);
    setAction({ kind: "menu", multisig });
  };
  const confirmPending = (multisig: string) => change((b) => confirmPendingSquadron(b, multisig));
  const unavailable = (keys: string[], testId: string) => (
    <UnavailableSquadrons query={listing} testId={testId} names={book.names}
      addresses={keys.filter(key => missing.has(key))}
      controls={key => book.added.includes(key) ? (
        <MoreButton label={`More for ${book.names[key] ?? shortAddress(key)}`} onClick={() => menu(key)} testId={`s03-row-${key}-more`} />
      ) : null} />
  );

  const renderRow = (multisig: string, isArchived: boolean) => {
    const item = byKey.get(multisig);
    const given = book.names[multisig];
    const common = { current: multisig === currentKey, onOpen: open, onMenu: menu, ...(isArchived ? { archived: true } : {}) };
    if (item) {
      const model: RowModel = toRowModel(item, given, failure.failed);
      return <Row key={multisig} row={model} {...common} />;
    }
    return <ExtraRow key={multisig} multisig={multisig} given={given} pending={pendingSquadronOf(book, multisig)} onConfirmed={confirmPending} {...common} />;
  };

  const nameOf = (multisig: string) => book.names[multisig] ?? byKey.get(multisig)?.name;
  const target = action?.multisig;
  const targetName = target === undefined ? "" : (nameOf(target) ?? shortAddress(target));
  const targetArchived = target !== undefined && archived.includes(target);

  const hasRows = active.length > 0 || archived.length > 0;
  const listState = classifySquadronsList({ isPending: listing.isPending, isError: listing.isError, error: listing.error, hasRows });
  useBehindRecheck(listState.autoRecheck, () => listing.refetch());
  const loading = listState.kind === "loading";
  const stale = (Boolean(listing.data) || listState.autoRecheck) && (listState.kind === "stale" || (hasRows && failure.retrying));
  const failed = !stale && (listState.kind === "error" || failure.retrying || (listing.isError && !listState.autoRecheck));
  const empty = listState.kind === "empty" && listing.search?.directError === undefined &&
    listing.search?.memberError === undefined && !listing.searchError;
  const addButton = (
    <Button tone="primary" small glyph="plus" testId="s03-add" onClick={() => setAdding(true)}>Add squadron</Button>
  );

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      setCopyFailed(value);
    }
  };
  useEffect(() => {
    if (action?.kind !== "menu" || copied !== action.multisig) return undefined;
    const t = setTimeout(() => {
      setCopied(null);
      setAction(null);
    }, 700);
    return () => clearTimeout(t);
  }, [copied, action]);

  return (
    <Page testId="s03">
      <Head title="Squadrons" action={addButton} />

      {stale ? (
        <StaleBanner onRetry={() => void listing.refetch()} testId="s03-stale">
          <Tag id="stale" /> <ReadErrorText error={failure.error} retrying={failure.retrying} fallback={listState.autoRecheck ? "Waiting for the second RPC endpoint…" : "Squadrons did not refresh."} />
        </StaleBanner>
      ) : null}

      {loading && !failed ? (
        <div className="ob-stack">
          <Line live>{listState.autoRecheck ? "Waiting for the second RPC endpoint…" : "Looking for squadrons…"}</Line>
          <RosterSkeleton rows={2} label="Squadrons" testId="s03-loading" />
        </div>
      ) : null}

      {failed ? (
        <ReadIssue testId="s03-error" error={failure.error} retrying={failure.retrying}
          retry={() => void listing.refetch()} fallback="Squadrons did not load. You can still add a multisig by address." />
      ) : null}

      <DiscoveryCoverage query={listing} testId="s03-search" />

      <SavedCreation>{saved => saved ? (
        <List label="Saved on this device" testId="s03-saved">
          <li>
            <Link className="ob-row ob-row--roster" to="/create" data-testid="s03-resume-create">
              <span className="ob-tile"><Glyph name="clock" /></span>
              <span className="ob-row__main">
                <strong className="os-t-label">{saved.title}</strong>
                <span className="os-t-body-small os-muted">{saved.detail}</span>
              </span>
              <Glyph name="right" />
            </Link>
          </li>
        </List>
      ) : empty ? (
        <section className="os-card s03-empty" data-testid="s03-empty">
          <span className="ob-choice-icon"><Glyph name="members" /></span>
          <h2 className="os-t-heading">{identity.mode === "none" ? "No squadrons yet" : "Know the address?"}</h2>
          <p className="os-t-body os-muted">Add a Squads v4 address or link to watch a treasury on {networkName} without signing.</p>
          <Link className="os-btn os-btn--line" to="/create" data-testid="s03-empty-create">Create a squadron</Link>
          {identity.mode === "none" ? (
            <Link className="os-btn os-btn--quiet" to="/connect" data-testid="s03-empty-connect">Find with wallet</Link>
          ) : null}
        </section>
      ) : null}</SavedCreation>

      <EarlierSquadrons key={network} />

      {visible.length > 0 ? <List label="Squadrons" testId="s03-list">{visible.map((k) => renderRow(k, false))}</List> : null}

      {unavailable(active, "s03-unavailable")}

      {hasRows ? (
        <p className="ob-lede os-t-body-small">
          {persistent ? `Opening a verified squadron saves it for ${networkName} on this device.` : `Couldn’t save the ${networkName} list. Changes last until you reload this page.`} Only authorized keys can sign.
        </p>
      ) : null}

      {archived.length > 0 ? (
        <section className="ob-group" data-testid="s03-archived">
          <button type="button" className="ob-group-toggle os-t-label" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((o) => !o)} data-testid="s03-archived-toggle">
            <svg className="os-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            Archived
            <span className="os-t-mono-small os-faint">{archived.length}</span>
          </button>
          {archivedOpen && visibleArchived.length > 0 ? <List label="Archived">{visibleArchived.map((k) => renderRow(k, true))}</List> : null}
          {archivedOpen ? unavailable(archived, "s03-archived-unavailable") : null}
        </section>
      ) : null}

      <AddSheet
        open={adding}
        onClose={() => setAdding(false)}
        canDiscover={identity.mode !== "none"}
        listedKeys={active.filter((multisig) => book.added.includes(multisig))}
        nameOf={nameOf}
        onAdd={(multisig) => change((b) => addSquadron(b, multisig))}
      />

      <Sheet open={action?.kind === "menu"} onClose={() => setAction(null)} label={targetName} title={targetName} testId="s03-menu">
        {copyFailed === target ? (
          <div className="ob-stack">
            <Line tone="review" live>Clipboard unavailable. Select the address to copy it.</Line>
            <bdi className="s03-address os-t-mono-small" dir="ltr">{target}</bdi>
          </div>
        ) : null}
        <List label={targetName}>
          {[
            { label: "Rename", testId: "s03-menu-rename", run: () => target !== undefined && setAction({ kind: "rename", multisig: target }) },
            targetArchived
              ? { label: "Restore", testId: "s03-menu-restore", run: () => { if (target !== undefined) change((b) => restoreSquadron(b, target)); setAction(null); } }
              : { label: "Archive", testId: "s03-menu-archive", run: () => { if (target !== undefined) change((b) => archiveSquadron(addSquadron(b, target), target)); setAction(null); } },
            { label: copied === target ? "Copied" : "Copy address", testId: "s03-menu-copy", run: () => target !== undefined && void copy(target) },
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
              change((b) => renameSquadron(b.added.includes(action.multisig) ? b : addSquadron(b, action.multisig), action.multisig, name));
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
