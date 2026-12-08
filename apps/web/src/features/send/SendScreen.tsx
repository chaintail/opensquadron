/**
 * S07 Send SOL and SPL: choose an asset and an amount, name a recipient, read the preview, create
 * the proposal. Data arrives through the hooks of src/data/api; the chain half is engine.ts.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { useSquadron, useBalances, useProposals } from "../../data/api/index.ts";
import { assetLabel, Link, navigate, ReadErrorText, useIdentity, useParams } from "../../app/index.ts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { Button, IconButton, KitStyles, NBSP, SourceChip, Tag, ToneTag, keepUnits, shortKey, tokenAmount, usd, Sheet } from "@opensquadron/ui-web";
import { compare, subtract } from "@opensquadron/risk";
import type { AssetRef, Exact } from "@opensquadron/contracts";
import "./send.css";
import { shownAmount } from "./model.ts";
import { contactsOf, readAddressBook } from "./addressbook.ts";
import { useChain } from "./chain.ts";
import { CreateSheet } from "./CreateSheet.tsx";
import type { PendingSend, TransferInput } from "./engine.ts";
import { Caret, PasteIcon, ScanIcon } from "./icons.tsx";
import {
  cleanAmount, holdingAmount, holdings, knownRecipients, labelOf, previewOf, quickAmount, readAmount, readRecipient, suggest, valueUsd,
} from "./model.ts";
import type { Holding, QuickKey } from "./model.ts";
import { canScan, Scanner } from "./Scanner.tsx";
import { useSimulation } from "./useSimulation.ts";
import { ADDED, WORDS } from "./words.ts";

/** Prices older than this read "old", as the source chip's rule. */
const FRESH_MS = 120_000;
const VAULT_INDEX = 0;

/** A bar the size of the value it stands for, so nothing moves when data arrives. */
function Skel({ wide }: { wide?: boolean }) {
  return <span className={wide ? "s07-skel s07-skel--wide" : "s07-skel"} aria-hidden />;
}

/** A label, the control, its validation message `space.1` below the control, then whatever belongs to the field. */
function Field({ label, htmlFor, message, id, control, children, testId }: { label: string; htmlFor?: string; message?: string | undefined; id?: string; control: ReactNode; children?: ReactNode; testId?: string }) {
  return (
    <div className="s07-field" data-testid={testId}>
      <label className="os-t-placard s07-label" htmlFor={htmlFor}>{label}</label>
      {control}
      {message ? <p className="s07-msg os-t-caption" role="alert" id={id}>{message}</p> : null}
      {children}
    </div>
  );
}

/** An icon button for glyphs the kit does not draw; same class, same hit area. */
function ToolButton({ label, onClick, disabled, testId, children }: { label: string; onClick: () => void; disabled?: boolean; testId?: string; children: ReactNode }) {
  return (
    <button type="button" className="os-iconbtn" aria-label={label} title={label} onClick={onClick} disabled={disabled} data-testid={testId}>
      {children}
    </button>
  );
}

function AssetDisc({ asset }: { asset: AssetRef }) {
  return <span className="s07-disc os-t-label" aria-hidden>{assetLabel(asset).slice(0, 1)}</span>;
}

function useAutosize(value: string) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return ref;
}

export function SendScreen() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const squadron = useSquadron({ multisig });
  const balances = useBalances({ multisig, vaultIndex: VAULT_INDEX });
  const key = identity.mode === "wallet" ? identity.key : null;

  const rows = useMemo<Holding[]>(() => (balances.data ? holdings(balances.data, VAULT_INDEX) : []), [balances.data]);
  const [mint, setMint] = useState<string | null>(null);
  const holding = rows.find((r) => r.asset.mint === mint) ?? rows[0];
  const asset = holding?.asset;
  const held = holding ? holdingAmount(holding) : "0";
  const symbol = asset ? assetLabel(asset) : "";

  const [amountText, setAmountText] = useState("");
  const [recipientText, setRecipientText] = useState("");
  const [memo, setMemo] = useState("");
  const [touched, setTouched] = useState({ amount: false, recipient: false });
  const [pickAsset, setPickAsset] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [signing, setSigning] = useState<null | { approve: boolean }>(null);
  const [pending, setPending] = useState<PendingSend | null>(null);
  useEffect(() => {
    setPending(null);
  }, [multisig, key]);

  const amount = readAmount(amountText, held);
  const recipient = readRecipient(recipientText);
  const members = squadron.data?.members ?? [];
  const me = members.find((m) => m.key === key);
  const contacts = useMemo(() => contactsOf(readAddressBook(), members, key), [members, key]);
  const proposals = useProposals({ multisig }, { enabled: recipient.kind === "ok" });
  const knownTo = useMemo(() => {
    const prior = (proposals.data ?? []).flatMap((p) => p.actions.flatMap((a) => (a.kind === "transfer" ? [a.to] : [])));
    return knownRecipients(contacts, prior);
  }, [contacts, proposals.data]);
  const isNew = (() => {
    if (recipient.kind !== "ok" || proposals.isPending) return false;
    if (knownTo.has(recipient.address)) return false;
    if (asset && asset.mint !== "SOL" && knownTo.has(associatedTokenAddress(recipient.address, asset.mint, TOKEN_PROGRAM))) return false;
    return true;
  })();
  const label = recipient.kind === "ok" ? labelOf(contacts, recipient.address) : null;

  const chain = useChain({ multisig, snapshot: squadron.data, balances: balances.data, key });
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  const formReady = amount.kind === "ok" && recipient.kind === "ok" && asset !== undefined;
  const mayPropose = me?.initiate === true;
  const input: TransferInput | null =
    formReady && key !== null && mayPropose && chain.status === "ready"
      ? { multisig: chain.multisig, vaultIndex: VAULT_INDEX, creator: key, asset, amount: amount.value, recipient: recipient.address, memo }
      : null;
  const { simulation, again } = useSimulation(rpc, input);

  const preview = previewOf(amount.kind === "ok" ? amount.value : "0", held, asset ?? { mint: "SOL", decimals: 9 });
  const amountMessage =
    amount.kind === "over" ? WORDS.overBalance : amount.kind === "zero" && touched.amount ? WORDS.zeroAmount : undefined;
  const recipientMessage = recipient.kind === "bad" && touched.recipient ? WORDS.badAddress : undefined;

  const price = holding?.balance.price;
  const usdText = (() => {
    const v = valueUsd(amount.kind === "ok" || amount.kind === "over" ? amount.value : "0", price?.value);
    return v === null ? null : usd(v, "halfEven");
  })();

  const pickQuick = (k: QuickKey) => {
    if (!asset) return;
    setAmountText(cleanAmount(quickAmount(k, held, asset), asset.decimals));
    setTouched((t) => ({ ...t, amount: true }));
  };
  const chooseAsset = (m: string) => {
    setMint(m);
    setAmountText("");
    setPickAsset(false);
  };
  const setRecipient = useCallback((v: string) => {
    setRecipientText(v);
    setTouched((t) => ({ ...t, recipient: true }));
  }, []);
  const paste = async () => {
    try {
      setRecipient((await navigator.clipboard.readText()).trim());
    } catch {
      // The browser refused clipboard access; the field stays as it was.
    }
  };
  const areaRef = useAutosize(recipientText);
  const amountId = useId();
  const recipientId = useId();
  const memoId = useId();
  const amountMsgId = useId();
  const recipientMsgId = useId();

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      // A press on the button or the item belongs to their own click; only a press elsewhere closes.
      if (e.target instanceof Element && e.target.closest(".s07-menuwrap")) return;
      setMenuOpen(false);
    };
    const t = setTimeout(() => document.addEventListener("pointerdown", close), 0);
    document.addEventListener("keydown", close);
    return () => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen]);

  // ---- state of the data ----
  const loading = squadron.isPending || balances.isPending;
  const failed = (squadron.isError && !squadron.data) || (balances.isError && !balances.data);
  const empty = !loading && !failed && rows.length === 0;
  const refreshFailed = !failed && (squadron.isRefetchError || balances.isRefetchError);
  const inert = loading || failed || empty;
  const retry = () => {
    void squadron.refetch();
    void balances.refetch();
  };

  // ---- the simulation tag ----
  const checked = simulation.state === "done" ? simulation.check : null;
  const simulated = checked?.verdict === "confirmed";
  const tag =
    simulation.state === "running" ? (
      <ToneTag tone="muted" glyph={null} testId="s07-sim-tag">{ADDED.simulating}</ToneTag>
    ) : simulated ? (
      <span data-testid="s07-sim-tag"><Tag id="simulatedAsVault" /></span>
    ) : checked?.verdict === "contradicted" ? (
      <span data-testid="s07-sim-tag"><Tag id="contradicted" /></span>
    ) : (
      <span data-testid="s07-sim-tag"><Tag id="notSimulated" /></span>
    );
  const canAgain = input !== null && simulation.state !== "running" && !simulated && simulation.state !== "stopped";

  // ---- what stands in place of the buttons ----
  const stop: string | null =
    identity.mode === "watch" ? `${ADDED.watchOnly} ${ADDED.watchOnlyFix}`
    : identity.mode === "none" ? ADDED.walletNeeded
    : !mayPropose && !loading && !failed ? ADDED.noPermission
    : chain.status === "needsPair" ? ADDED.needSecondEndpoint
    : simulation.state === "stopped" ? (simulation.reason === "endpoints" ? ADDED.endpointsDisagree : simulation.message)
    : null;

  const ready = simulated && input !== null && simulation.state === "done" && !inert;
  const walletName = identity.mode === "wallet" ? identity.walletName : "";
  const holdsToApprove = me?.vote === true;

  const back = () => {
    if (window.history.length > 1) window.history.back();
    else navigate(`/s/${encodeURIComponent(multisig)}/assets`);
  };

  return (
    <div className="s07" data-testid="s07" data-state={loading ? "loading" : failed ? "error" : empty ? "empty" : "ready"}>
      <KitStyles />
      <header className="s07-head">
        <IconButton glyph="back" label={ADDED.back} onClick={back} className="s07-back" />
        <h1 className="os-t-title s07-title">{WORDS.send}</h1>
      </header>

      {failed ? (
        <div className="s07-note s07-note--stop" role="alert" data-testid="s07-error">
          <p className="os-t-label">{ADDED.loadFailed}</p>
          <p className="os-t-caption"><ReadErrorText error={squadron.error ?? balances.error} fallback={ADDED.loadFailedFix} /></p>
          <Button small onClick={retry} testId="s07-retry">{ADDED.tryAgain}</Button>
        </div>
      ) : null}
      {empty ? (
        <div className="s07-note" role="status" data-testid="s07-empty">
          <p className="os-t-label">{ADDED.emptyTitle}</p>
          <p className="os-t-caption">{ADDED.emptyFix}</p>
          <Link to={`/s/${encodeURIComponent(multisig)}/assets`} className="os-btn os-btn--small os-btn--secondary">{ADDED.openAssets}</Link>
        </div>
      ) : null}
      {refreshFailed ? (
        <div className="s07-note s07-note--review" role="status" data-testid="s07-stale">
          <p className="os-t-label">{ADDED.refreshFailed}</p>
          <Button small onClick={retry}>{ADDED.tryAgain}</Button>
        </div>
      ) : null}

      <div className="s07-cols">
        <section className="s07-form os-card" aria-label={WORDS.send} aria-busy={loading}>
          <div className="s07-pair">
            <Field label={WORDS.from} testId="s07-vault" control={
              <div className="s07-box s07-box--static">
                <span className="os-t-label">{WORDS.vault0}</span>
                <span className="os-t-caption s07-sub" data-numeric="">
                  {holding && asset ? tokenAmount(held, symbol, asset.decimals, "towardZero") : <Skel />}
                </span>
              </div>
            } />
            <Field label={WORDS.asset} htmlFor={`${amountId}-asset`} testId="s07-asset" control={
              <button
                type="button"
                id={`${amountId}-asset`}
                className="s07-box s07-select os-press"
                disabled={inert || rows.length < 2}
                aria-haspopup="dialog"
                onClick={() => setPickAsset(true)}
              >
                {asset ? <AssetDisc asset={asset} /> : <span className="s07-disc" aria-hidden />}
                <span className="os-t-label s07-grow">{asset ? symbol : <Skel />}</span>
                {rows.length > 1 ? <Caret /> : null}
              </button>
            } />
          </div>

          <Field label={WORDS.amount} htmlFor={amountId} message={amountMessage} id={amountMsgId} testId="s07-amount-field" control={
            <div className={`s07-box s07-amountbox${amountMessage ? " has-error" : ""}`}>
              <input
                id={amountId}
                className="s07-amount os-t-display"
                data-testid="s07-amount"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                value={amountText}
                disabled={inert}
                aria-invalid={amountMessage ? true : undefined}
                aria-describedby={amountMessage ? amountMsgId : undefined}
                onChange={(e: ChangeEvent<HTMLInputElement>) => {
                  setAmountText(cleanAmount(e.target.value, asset?.decimals ?? 0));
                  setTouched((t) => ({ ...t, amount: true }));
                }}
              />
              <span className="os-t-label s07-unit">{symbol}</span>
            </div>
          }>
            <div className="s07-usd os-t-caption" data-numeric="">
              {loading ? <Skel /> : usdText === null ? NBSP : <span>{usdText}</span>}
              {price && !loading ? <SourceChip reading={price} now={Date.now()} freshMs={FRESH_MS} testId="s07-price" /> : null}
            </div>
            <div className="s07-quick" role="group" aria-label={WORDS.amount}>
              <Button small className="s07-quickbtn" disabled={inert} onClick={() => pickQuick("25")} testId="s07-quick-25">{WORDS.quick25}</Button>
              <Button small className="s07-quickbtn" disabled={inert} onClick={() => pickQuick("50")} testId="s07-quick-50">{WORDS.quick50}</Button>
              <Button small className="s07-quickbtn" disabled={inert} onClick={() => pickQuick("max")} testId="s07-quick-max">{WORDS.quickMax}</Button>
            </div>
          </Field>

          <Field label={WORDS.recipient} htmlFor={recipientId} message={recipientMessage} id={recipientMsgId} testId="s07-recipient-field" control={
            <div className={`s07-box s07-recipientbox${recipientMessage ? " has-error" : ""}`}>
              <textarea
                id={recipientId}
                ref={areaRef}
                rows={1}
                className="s07-recipient os-t-mono"
                data-testid="s07-recipient"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                value={recipientText}
                disabled={inert}
                aria-invalid={recipientMessage ? true : undefined}
                aria-describedby={recipientMessage ? recipientMsgId : undefined}
                onChange={(e) => setRecipient(e.target.value.replace(/\s+/g, ""))}
              />
              <div className="s07-tools">
                <ToolButton label={WORDS.paste} onClick={() => void paste()} disabled={inert} testId="s07-paste"><PasteIcon /></ToolButton>
                {canScan() ? <ToolButton label={WORDS.scan} onClick={() => setScanning(true)} disabled={inert} testId="s07-scan"><ScanIcon /></ToolButton> : null}
              </div>
            </div>
          }>
            {recipient.kind === "ok" ? (
              <p className="s07-resolved os-t-caption">
                {label !== null ? <span data-testid="s07-label">{label}</span> : null}
                {isNew ? <ToneTag tone="review" testId="s07-new">{WORDS.newRecipient}</ToneTag> : null}
              </p>
            ) : null}
            {recipient.kind !== "ok" && contacts.length > 0 && !inert ? (
              <div className="s07-book" role="group" aria-label={WORDS.addressBook}>
                <p className="os-t-placard s07-booktitle">{WORDS.addressBook}</p>
                {suggest(contacts, recipientText).map((c) => (
                  <button key={c.address} type="button" className="s07-contact os-press" onClick={() => setRecipient(c.address)}>
                    <span className="os-t-label">{c.label}</span>
                    <span className="os-t-mono s07-contactkey">{shortKey(c.address)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </Field>

          <Field label={WORDS.memo} htmlFor={memoId} control={
            <div className="s07-box">
              <input id={memoId} className="s07-memo os-t-body" data-testid="s07-memo" maxLength={64} placeholder={WORDS.optional} value={memo} disabled={inert} onChange={(e) => setMemo(e.target.value)} />
            </div>
          } />
        </section>

        <aside className="s07-preview os-card" aria-label={WORDS.preview}>
          <h2 className="os-t-placard s07-previewtitle">{WORDS.preview}</h2>
          <dl className="s07-rows">
            <div className="s07-row" data-testid="s07-preview-fee">
              <dt className="os-t-body">{WORDS.fee}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : `${preview.fee}${NBSP}SOL`}</dd>
            </div>
            <div className="s07-row" data-testid="s07-preview-rent">
              <dt className="os-t-body">{WORDS.rent}<span className="os-t-caption s07-note-line">{WORDS.rentNote}</span></dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : `${preview.rent}${NBSP}SOL`}</dd>
            </div>
            <div className="s07-row" data-testid="s07-preview-after">
              <dt className="os-t-body">{WORDS.after}{preview.keepsReserve !== null ? <span className="os-t-caption s07-note-line">{WORDS.keeps(`${preview.keepsReserve}${NBSP}SOL`)}</span> : null}</dt>
              <dd className="os-t-body" data-numeric="">
                {asset ? shownAmount(amount.kind === "ok" ? preview.after : held, symbol, asset.decimals) : <Skel />}
              </dd>
            </div>
            <div className="s07-row" data-testid="s07-preview-gets">
              <dt className="os-t-body">{WORDS.gets}</dt>
              <dd className="os-t-body" data-numeric="">
                {asset ? shownAmount(preview.gets, symbol, asset.decimals) : <Skel />}
              </dd>
            </div>
            <div className="s07-row s07-row--tag">
              <dt className="s07-tagcell">{loading ? <Skel /> : tag}</dt>
              <dd>
                {canAgain ? <Button small onClick={again} testId="s07-simulate-again">{WORDS.simulateAgain}</Button> : null}
              </dd>
            </div>
          </dl>

          <div className="s07-actions">
            {stop !== null ? (
              <div className="os-block s07-stop" role="status" data-testid="s07-stop">{stop}</div>
            ) : (
              <div className="s07-split">
                <Button tone="primary" wide disabled={!ready} onClick={() => setSigning({ approve: false })} testId="s07-create">{WORDS.create}</Button>
                {holdsToApprove ? (
                  <div className="s07-menuwrap">
                    <button type="button" className="os-btn os-btn--primary s07-chevron" disabled={!ready} aria-label={ADDED.moreOptions} aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((o) => !o)} data-testid="s07-create-menu">
                      <Caret />
                    </button>
                    {menuOpen ? (
                      <div className="s07-menu" role="menu">
                        <button type="button" role="menuitem" className="s07-menuitem os-t-label os-press" onClick={() => { setMenuOpen(false); setSigning({ approve: true }); }} data-testid="s07-create-approve">{WORDS.createApprove}</button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </div>
          <p className="s07-keyline os-t-mono-small" data-testid="s07-keyline">{identity.mode === "wallet" ? WORDS.signsWith(walletName, shortKey(identity.key)) : NBSP}</p>
        </aside>
      </div>

      <Sheet open={pickAsset} onClose={() => setPickAsset(false)} label={ADDED.pickAsset} title={WORDS.asset} testId="s07-asset-sheet">
        <div className="s07-assets" role="listbox" aria-label={WORDS.asset}>
          {rows.map((r) => (
            <button key={r.asset.mint} type="button" role="option" aria-selected={r.asset.mint === asset?.mint} className="s07-assetrow os-press" onClick={() => chooseAsset(r.asset.mint)}>
              <AssetDisc asset={r.asset} />
              <span className="os-t-label s07-grow">{assetLabel(r.asset)}</span>
              <span className="os-t-caption" data-numeric="">{tokenAmount(holdingAmount(r), assetLabel(r.asset), r.asset.decimals, "towardZero")}</span>
            </button>
          ))}
        </div>
      </Sheet>
      <Scanner open={scanning} onClose={() => setScanning(false)} onFound={(a) => { setRecipient(a); setScanning(false); }} />
      {signing && input && simulation.state === "done" && rpc ? (
        <CreateSheet open onClose={() => setSigning(null)} rpc={rpc} broadcast={broadcast} pending={pending} onPendingChange={setPending} input={input} planned={simulation.planned} alsoApprove={signing.approve} routeMultisig={multisig} />
      ) : null}
    </div>
  );
}
