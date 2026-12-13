/** S07 Send. The form is editable. A review and any unconfirmed signature keep their own exact context. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, KitStyles, NBSP, SourceChip, Tag, ToneTag, shortKey, usd, Sheet } from "@opensquadron/ui-web";
import type { AssetRef, ValuedBalance } from "@opensquadron/contracts";
import { associatedTokenAddress } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { PRICE_FRESH_MS, outdated, positive } from "../../data/market/prices.ts";
import { useSquadron, useAccountBalances, useProposalHead } from "../../data/api/index.ts";
import {
  IdentityControl, Link, navigate, ReadErrorText, useIdentity, useLocation, useOpenConnection, useOpenIdentity,
  useParams, usePushedScreen, useSettings,
} from "../../app/index.ts";
import { useAddressBook } from "../addressbook/store.ts";
import { sourceNote } from "./accounts.ts";
import { contactsOf } from "./addressbook.ts";
import { useChain } from "./chain.ts";
import { CreateSheet } from "./CreateSheet.tsx";
import type { Review, SignedTransfer } from "./CreateSheet.tsx";
import { readSubmission, recoveryProblem, submissionKey } from "./pending.ts";
import { ReceiptError, settleReceipt } from "./settlement.ts";
import { SigningNetworkError } from "../../app/cluster.ts";
import { looksLikePayment } from "../../app/paymentRequest.ts";
import { accountRent, broadcastPreparedTransfer, plannedFor } from "./engine.ts";
import type { TransferInput } from "./engine.ts";
import { Caret, PasteIcon, ScanIcon } from "./icons.tsx";
import {
  assetIdentity, balanceText, holdingAmount, transferSources, knownRecipients, previewOf, quickAmount, readRecipient,
  memoIssue, RECIPIENT_LIMIT, sendLabel, sendSelection, shownAmount, valueUsd,
} from "./model.ts";
import { blank, chosen, evaluate, lostContact } from "./payments.ts";
import type { Entry, PaymentRow } from "./payments.ts";
import { canScan, Scanner } from "./Scanner.tsx";
import { PaymentConfirmation, usePaymentInput } from "./PaymentInput.tsx";
import { DraftPreview, DraftStop } from "./DraftPreview.tsx";
import { changedDraft, checkTransferDraft, hasDraftQuery } from "./transferDraft.ts";
import type { DraftCheck, TransferTerms } from "./transferDraft.ts";
import { useSimulation } from "./useSimulation.ts";
import { ADDED, WORDS } from "./words.ts";
import "./send.css";

const NATIVE = { mint: "SOL", decimals: 9 } as const;

function Skel() {
  return <span className="s07-skel" aria-hidden />;
}

function AssetDisc({ asset }: { asset: AssetRef }) {
  return <span className="s07-disc os-t-label" aria-hidden>{sendLabel(asset).slice(0, 1)}</span>;
}

function ToolButton({ label, onClick, disabled, testId, children }: {
  label: string; onClick: () => void; disabled: boolean; testId: string; children: ReactNode;
}) {
  return (
    <button type="button" className="os-iconbtn" aria-label={label} title={label} onClick={onClick} disabled={disabled} data-testid={testId}>
      {children}
    </button>
  );
}

function useAutosize(value: string, many = false) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = () => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [value, many]);
  return ref;
}

function PriceEstimate({ price, amount }: {
  price: ValuedBalance["price"];
  amount: string;
}) {
  const [tick, setNow] = useState(Date.now);
  useEffect(() => {
    if (!price) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [price]);
  if (!price || !positive(price.value)) return <div className="s07-usd os-t-caption">USD price unavailable</div>;
  const now = Math.max(tick, Date.now());
  const total = amount !== "0" && !outdated(price, now) ? valueUsd(amount, price.value) : null;
  return (
    <div className="s07-usd os-t-caption" data-numeric="">
      {total !== null ? <span data-testid="s07-estimate">{total === "0" ? "<$0.01" : `≈ ${usd(total, "halfEven")}`}</span> : null}
      <SourceChip reading={price} now={now} freshMs={PRICE_FRESH_MS[price.source]} testId="s07-price" />
    </div>
  );
}

function PaymentFields({
  row, position, many, scope, inert, symbol, mint, controls, update, remove, capture,
}: {
  row: PaymentRow;
  position: number;
  many: boolean;
  scope: string;
  inert: boolean;
  symbol: string;
  mint: string | undefined;
  controls: { asset: ReactNode; balance: ReactNode; detail: ReactNode };
  update: (change: (entry: Entry) => Entry) => void;
  remove: () => void;
  capture: ReturnType<typeof usePaymentInput>;
}) {
  const amountId = useId();
  const recipientId = useId();
  const { entry, amountMessage, recipient, recipientMessage, choices, label, isNew } = row;
  const areaRef = useAutosize(entry.recipient, many);
  const id = (name: string) => `s07-${name}${position === 1 ? "" : "-" + position}`;
  const tool = (label: string) => many ? `${label} for recipient ${position}` : label;
  const choose = (value: string, picked?: Entry["picked"]) => update(e => chosen(e, value, picked));
  const setAmount = (value: string) => update(e => ({ ...e, amount: value }));
  const incoming = capture.row === entry.id ? capture.value : null;
  const copied = entry.fromPayment;
  const edited = copied && (entry.recipient !== copied.recipient || entry.amount !== copied.amount || mint !== copied.mint);
  const addressField = (
    <div className="s07-field" data-testid={id("recipient-field")}>
      <div className={many ? "s07-recipient-title" : undefined}>
        <label className="os-t-label s07-label" htmlFor={recipientId}>{many ? `Recipient ${position}` : WORDS.recipient}</label>
        {many && <button type="button" className="s07-inline os-t-label os-press" disabled={inert}
          aria-label={`Remove recipient ${position}`} onClick={remove} data-testid={id("remove")}>Remove</button>}
      </div>
      <div className={`s07-box s07-recipientbox${recipientMessage ? " has-error" : ""}`}>
        <textarea id={recipientId} ref={areaRef} rows={1} className="s07-recipient os-t-mono" data-testid={id("recipient")}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" dir="ltr" placeholder="Address, contact or Solana Pay"
          value={entry.recipient} disabled={inert} aria-invalid={!!recipientMessage}
          aria-describedby={incoming?.kind === "error" ? `${recipientId}-input` : recipientMessage ? `${recipientId}-error` : undefined}
          onPaste={event => {
            const text = event.clipboardData.getData("text");
            if (looksLikePayment(text)) {
              event.preventDefault();
              if (!inert) capture.read(entry.id, text);
            }
          }}
          onChange={e => choose(e.target.value)} />
        <div className="s07-tools">
          <ToolButton label={tool(WORDS.paste)} onClick={() => void capture.paste(entry.id)} disabled={inert} testId={id("paste")}><PasteIcon /></ToolButton>
          {canScan() ? <ToolButton label={tool(WORDS.scan)} onClick={() => capture.scan(entry.id)} disabled={inert} testId={id("scan")}><ScanIcon /></ToolButton> : null}
        </div>
      </div>
      {(incoming?.kind === "clipboard" || incoming?.kind === "error") && (
        <div className="s07-capture" data-testid={id("capture")}>
          <p className="os-t-caption" role={incoming.kind === "error" ? "alert" : "status"} id={`${recipientId}-input`}>
            {incoming.kind === "error" ? incoming.message : "Reading clipboard…"}
          </p>
          <button className="s07-inline os-t-label os-press" type="button" onClick={capture.cancel}>
            {incoming.kind === "error" ? "Dismiss" : "Cancel"}
          </button>
        </div>
      )}
      {copied && <p className="s07-help os-t-caption" role="status" data-testid={id("payment-origin")}>
        {edited ? "Edited after copying from Solana Pay. Verify the new details."
          : copied.amount ? "Copied from Solana Pay. Check the recipient and amount."
          : "Address from Solana Pay. Choose your own amount."}
      </p>}
      {recipientMessage ? <p className="s07-msg os-t-caption" role="alert" id={`${recipientId}-error`}>{recipientMessage}</p> : null}
      {recipient.kind === "ok" && !recipientMessage ? (
        <div className="s07-resolved os-t-caption">
          {label !== null ? <bdi data-testid={id("label")}>{label}</bdi> : null}
          {isNew && <ToneTag tone="review" testId={id("new")}>{WORDS.newRecipient}</ToneTag>}
          {entry.fromLink ? <span data-testid={id("linked-recipient")}>Address from a link. Verify the full address.</span>
            : isNew ? "Verify the full address." : null}
        </div>
      ) : null}
      {recipient.kind !== "ok" && choices.length > 0 && !inert ? (
        <div className="s07-book" role="group" aria-label={tool(WORDS.addressBook)}>
          {choices.map(c => (
            <button key={c.address} type="button" className="s07-contact os-press" onClick={() =>
              choose(c.address, c.from === "book" ? { address: c.address, label: c.label, scope } : undefined)}>
              <bdi className="os-t-label">{c.label}</bdi>
              <span className="os-t-mono-small s07-contactkey">{shortKey(c.address)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
  const amountField = (
    <div className="s07-field" data-testid={id("amount-field")}>
      <div className="s07-topline">
        <label className="os-t-label" htmlFor={amountId}>{WORDS.amount}{many && <span className="os-sr"> for recipient {position}</span>}</label>
        {many ? <button type="button" className="s07-inline os-t-label os-press" disabled={inert || row.remaining === "0"}
          onClick={() => setAmount(row.remaining)} aria-label={tool("Use remaining balance")} data-testid={id("remaining")}>
          Use remaining
        </button> : controls.balance}
      </div>
      <div className={`s07-box s07-amountbox${amountMessage ? " has-error" : ""}`}>
        <input id={amountId} className="s07-amount os-t-display" data-long={entry.amount.length > 8 || undefined}
          data-testid={id("amount")} inputMode="decimal" autoComplete="off" placeholder="0" value={entry.amount}
          disabled={inert} aria-invalid={!!amountMessage} aria-describedby={amountMessage ? `${amountId}-error` : undefined}
          onChange={e => setAmount(e.target.value)}
          onPaste={e => {
            // Never let a browser collapse separate pasted lines into one larger amount.
            const value = e.clipboardData.getData("text").trim();
            if (/[\r\n]/.test(value)) { e.preventDefault(); setAmount(value.replace(/[\r\n]+/g, " ")); }
          }}
        />
        {many ? <span className="os-t-label">{symbol}</span> : controls.asset}
      </div>
      {amountMessage ? <p className="s07-msg os-t-caption" role="alert" id={`${amountId}-error`}>{amountMessage}</p> : null}
      {many ? null : controls.detail}
    </div>
  );
  return many ? <div className="s07-payment" role="group" aria-label={`Payment ${position}`}>
    {addressField}
    {amountField}
  </div> : <>{amountField}{addressField}</>;
}

/** The shell owns the back button and tab bar. Never cover tabs with the phone review button. */
export function SendScreen() {
  const { multisig = "" } = useParams();
  const { settings } = useSettings();
  return <SendEntry key={multisig} multisig={multisig}
    network={settings.network === "devnet" ? "Devnet" : "Mainnet"} />;
}

type Handoff =
  | { step: "ordinary" | "changed" }
  | { step: "preview"; hash: string; search: string; network: string; draft: DraftCheck }
  | { step: "copied"; terms: TransferTerms; network: string };

function SendEntry({ multisig, network }: { multisig: string; network: string }) {
  const { pathname, search, hash } = useLocation();
  // Capture one arrival. A later URL edit must never replace a recipient or revive a stale draft.
  const [handoff, setHandoff] = useState<Handoff>(() => hash || hasDraftQuery(search)
    ? { step: "preview", hash, search, network, draft: checkTransferDraft(hash, search, multisig, Date.now()) }
    : { step: "ordinary" });
  const changed = handoff.step === "preview"
    ? handoff.hash !== hash || handoff.search !== search || handoff.network !== network
    : handoff.step === "copied" ? !!(hash || search) || handoff.network !== network
      : handoff.step === "ordinary" && !!(hash || hasDraftQuery(search));
  useEffect(() => {
    if (changed) setHandoff(current => current === handoff ? { step: "changed" } : current);
  }, [changed, handoff]);
  const finish = (terms?: TransferTerms) => {
    setHandoff(terms ? { step: "copied", terms, network } : { step: "ordinary" });
    navigate(pathname, { replace: true });
  };
  const fresh = () => finish();
  const draft = handoff.step === "copied" ? handoff.terms : null;
  const selection = changed ? null : draft
    ? { vaultIndex: draft.vaultIndex, mint: draft.mint, recipient: draft.to, source: undefined }
    : handoff.step === "ordinary" ? sendSelection(search, network === "Devnet" ? "devnet" : "mainnet-beta") : null;

  // Reuse the form's read. Back may carry a known source, never other link or draft terms.
  const squadron = useSquadron({ multisig }, { enabled: !!selection });
  const index = !draft && new URLSearchParams(search).has("vault") ? selection?.vaultIndex : undefined;
  const assetsPath = useMemo(() => {
    const base = `/s/${encodeURIComponent(multisig)}/assets`;
    if (index === undefined || squadron.isError || squadron.data?.multisig !== multisig) return base;
    const matches = squadron.data.vaults.filter(v => v.index === index);
    if (matches.length !== 1) return base;
    try { return matches[0]!.address === vaultPda(multisig, index) ? `${base}?vault=${index}` : base; }
    catch { return base; }
  }, [multisig, index, squadron.isError, squadron.data]);
  const wallet = useMemo(() => <IdentityControl />, []);
  usePushedScreen({ title: WORDS.send, back: assetsPath, backLabel: "Assets", trailing: wallet });
  if (changed || handoff.step === "changed") return <DraftStop problem={changedDraft} fresh={fresh} />;
  if (handoff.step === "preview") return "problem" in handoff.draft ?
    <DraftStop problem={handoff.draft.problem} fresh={fresh} /> :
    <DraftPreview draft={handoff.draft} hash={hash} path={pathname} network={network} copy={finish} fresh={fresh} />;

  if (!selection) return (
    <section className="s07-note s07-note--stop" role="alert" data-testid="s07-invalid-selection">
      <p>This link contains an invalid or repeated recipient, vault or token, or a source for another network. Choose the details again in Assets.</p>
      <Link to={assetsPath} className="os-btn os-btn--secondary">{ADDED.openAssets}</Link>
    </section>
  );
  return <TransferForm key={JSON.stringify([multisig, selection, network, handoff.step])} multisig={multisig} assetsPath={assetsPath} squadron={squadron}
    vaultIndex={selection.vaultIndex} initialMint={selection.mint} initialRecipient={selection.recipient ?? ""} network={network}
    initialSource={selection.source} draft={draft} fresh={fresh} />;
}

function TransferForm({ multisig, assetsPath, squadron, vaultIndex, initialMint, initialSource, initialRecipient, network, draft, fresh }: {
  squadron: ReturnType<typeof useSquadron>;
  multisig: string; assetsPath: string; vaultIndex: number; initialMint: string | null; initialRecipient: string; network: string;
  initialSource: string | undefined; draft: TransferTerms | null; fresh: () => void;
}) {
  const vault = `Vault ${vaultIndex}`;
  const { identity } = useIdentity();
  const wallet = useWallet();
  const openIdentity = useOpenIdentity();
  const openConnection = useOpenConnection();
  const balances = useAccountBalances({ multisig, vaultIndex });
  const key = identity.mode === "wallet" ? identity.key : null;
  const { rows: sources, multiple, groups } = useMemo(() => transferSources(balances.data ?? [], vaultIndex), [balances.data, vaultIndex]);
  const rows = draft ? sources.filter(row => !multiple.has(row.asset.mint)) : sources;
  const blocked = [...groups.values()].filter(group => group.accounts && !group.available);
  const vaultAddress = squadron.data?.vaults.find(v => v.index === vaultIndex)?.address;
  // A split source requires an explicit selection, including when it ranks first by value.
  // Keep the selected key when the feed reorders or an account disappears.
  const [{ mint, source }, setSelection] = useState({ mint: initialMint, source: initialSource });
  const candidate = mint === null ? rows.find(row => !multiple.has(row.asset.mint)) : rows.find(row => row.asset.mint === mint);
  const group = groups.get(mint ?? candidate?.asset.mint ?? rows[0]?.asset.mint ?? blocked[0]?.asset.mint ?? "");
  const evidence = candidate?.balance.tokenAccount;
  const invalidSource = useMemo(() => {
    if (!candidate || !evidence) return false;
    try {
      return !vaultAddress || vaultAddress !== candidate.balance.owner || vaultAddress !== vaultPda(multisig, vaultIndex) ||
        associatedTokenAddress(vaultAddress, candidate.asset.mint, evidence.program) !== evidence.address;
    } catch {
      return true;
    }
  }, [candidate, evidence, vaultAddress, vaultIndex, multisig]);
  const staleSource = source !== undefined && source !== evidence?.address;
  const needsSelection = !source && group?.available && group.accounts > 1;
  const holding = invalidSource || staleSource || needsSelection ? undefined : candidate;
  const asset = holding?.asset;
  useLayoutEffect(() => {
    if (asset && (mint === null || (!source && evidence))) setSelection({ mint: asset.mint, source: evidence?.address });
  }, [asset, mint, source, evidence]);
  const held = holding ? holdingAmount(holding) : "0";
  const symbol = asset ? sendLabel(asset) : "";
  const [entries, setEntries] = useState<Entry[]>(() => [
    { id: 0, amount: draft?.amount ?? "", recipient: initialRecipient, fromLink: initialRecipient !== "" },
  ]);
  const sequence = useRef(0);
  const focusRecipient = useRef<number | null>(null);
  const focusAmount = useRef(false);
  const form = useRef<HTMLElement>(null);
  const [memo, setMemo] = useState(draft?.memo ?? "");
  const memoError = memoIssue(memo);
  const memoRef = useAutosize(memo);
  const provenance = useRef<HTMLParagraphElement | null>(null);
  useLayoutEffect(() => { provenance.current?.focus(); }, []);
  const [pickAsset, setPickAsset] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const receiptKey = submissionKey(network, multisig);
  const [recovery, setRecovery] = useState(() => readSubmission(receiptKey));
  const previous = recovery.kind === "pending" ? recovery.receipt : null;
  const storageError = recoveryProblem(recovery);
  const [pending, setPending] = useState<{ review: Review; entry: SignedTransfer } | null>(null);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key !== receiptKey && event.key !== null) return;
      setRecovery(readSubmission(receiptKey));
      if (pending) {
        setPending(null);
        setReview(null);
      }
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [receiptKey, pending]);
  const [resumeMessage, setResumeMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const { settings } = useSettings();
  const resumeAbort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setChecking(false);
    return () => {
      resumeAbort.current?.abort();
      resumeAbort.current = null;
    };
  }, [settings, identity.mode, key, wallet.wallet?.adapter, previous?.signature, previous?.index, previous?.lastValidBlockHeight]);
  // The durable receipt belongs to this squadron. Drop any old wallet-specific review
  // and let the newly selected account start its own read-only check.
  useLayoutEffect(() => {
    setResumeMessage("");
    if (pending) {
      setReview(null);
      setPending(null);
      setRecovery(readSubmission(receiptKey));
    }
  }, [settings, identity.mode, key, wallet.wallet?.adapter, receiptKey]);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuItem = useRef<HTMLButtonElement>(null);
  const memoId = useId();
  const members = squadron.data?.members ?? [];
  const me = members.find(m => m.key === key);
  const { book, scope } = useAddressBook();
  const contacts = useMemo(() => contactsOf(book.state === "ready" ? book.entries : [], members, key), [members, key, book]);
  const proposals = useProposalHead({ multisig }, { enabled: entries.some(row => readRecipient(row.recipient).kind === "ok") });
  const known = useMemo(() => {
    // A proposal alone never establishes a trusted recipient. Older addresses outside the
    // verified recent window get the same address check as an unfamiliar destination.
    const prior = (proposals.isError ? [] : proposals.data ?? [])
      .filter(p => p.status === "executed" && p.read.match && !p.stale && p.multisig === multisig)
      .flatMap(p => p.actions.flatMap(a => (a.kind === "transfer" ? [a.to] : [])));
    return knownRecipients(contacts, prior);
  }, [contacts, proposals.data, proposals.isError, multisig]);
  const { rows: lines, total, payments, metadata, combinedError, many, max } = evaluate(entries,
    { asset, symbol, held, multisig, vault, vaultAddress, payer: key, contacts, scope, known });
  const changedContact = lines.some(row => row.changed);
  useLayoutEffect(() => {
    // Editing a saved label can clear that row, never replace its destination silently.
    if (changedContact) setEntries(current => current.map(row =>
      lostContact(row, scope, contacts) ? { ...chosen(row, ""), contactNotice: true } : row));
  }, [changedContact, scope, contacts]);
  useLayoutEffect(() => {
    if (focusAmount.current) {
      focusAmount.current = false;
      const node = form.current?.querySelector<HTMLInputElement>(".s07-amount");
      node?.focus({ preventScroll: true });
      node?.scrollIntoView({ block: "center" });
      return;
    }
    if (focusRecipient.current === null) return;
    const node = form.current?.querySelectorAll<HTMLTextAreaElement>(".s07-recipient")[focusRecipient.current];
    focusRecipient.current = null;
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "center" });
  }, [entries]);
  const loading = squadron.isPending || balances.isPending;
  const failed = (squadron.isError && !squadron.data) || (balances.isError && !balances.data);
  const empty = !loading && !failed && mint === null && !group;
  const missing = !empty && !loading && !failed && !holding;
  const refreshFailed = !failed && (squadron.isRefetchError || balances.isRefetchError);
  const unavailable = loading || failed || empty || missing;
  const inert = unavailable || pending !== null || previous !== null;
  const chain = useChain({ multisig, snapshot: squadron.data, balances: balances.data, key, vaultIndex });
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  const checkPrevious = async () => {
    if (!previous || !rpc || checking || resumeAbort.current) return;
    const abort = new AbortController();
    resumeAbort.current = abort;
    setChecking(true);
    setResumeMessage("");
    try {
      const result = await settleReceipt({
        key: receiptKey, receipt: previous, settings, resumeOnly: true,
        current: () => !abort.signal.aborted,
        broadcast: () => broadcastPreparedTransfer({
          rpc, broadcast, resumeOnly: true, signedB64: "", signature: previous.signature,
          lastValidBlockHeight: previous.lastValidBlockHeight, signal: abort.signal,
        }),
      });
      if (abort.signal.aborted) return;
      if (result.state === "confirmed" || result.state === "failed" || result.state === "expired") {
        setRecovery(readSubmission(receiptKey));
        if (result.state === "confirmed") navigate(`/s/${encodeURIComponent(multisig)}/proposals/${previous.index}`);
        else setResumeMessage("The previous proposal failed or expired. Review the transfer before trying again.");
      } else setResumeMessage("Confirmation is still pending. Check again before creating another proposal.");
    } catch (error) {
      if (abort.signal.aborted) return;
      setRecovery(readSubmission(receiptKey));
      setResumeMessage(error instanceof SigningNetworkError || error instanceof ReceiptError
        ? error.message : "Couldn’t verify the previous proposal. Check again when connected.");
    } finally {
      if (resumeAbort.current === abort) {
        resumeAbort.current = null;
        setChecking(false);
      }
    }
  };
  const mayPropose = me?.initiate === true && wallet.connected && !!wallet.signTransaction;
  const mismatched = !!holding && !!broadcast && (!vaultAddress || vaultAddress !== holding.balance.owner);
  const update = useCallback((id: number, change: (row: Entry) => Entry) => {
    setEntries(current => current.map(row => row.id === id ? change(row) : row));
  }, []);
  const acceptAddress = useCallback((id: number, address: string) => {
    update(id, row => chosen(row, address));
  }, [update]);
  // Late device results and open confirmations expire on any intervening edit or source change.
  const captureRevision = useMemo(() => ({}), [
    entries, memo, scope, settings, identity.mode, key, wallet.wallet?.adapter, wallet.connected, wallet.publicKey,
    multisig, squadron.data?.multisig, vaultIndex, vaultAddress, mint, asset?.decimals, source, evidence?.program, holding?.raw, holding?.balance.owner,
    pickAsset, review, inert, refreshFailed, storageError, changedContact,
  ]);
  const capture = usePaymentInput(captureRevision, {
    network: settings.network, multisig, vaultIndex, vault: vaultAddress, holding, groups, source, payer: key,
    many, assistant: !!draft, unavailable: inert || refreshFailed || !!storageError || squadron.data?.multisig !== multisig,
  }, acceptAddress);
  const request = capture.value?.kind === "request" ? capture.value.terms : null;
  const copyPayment = () => {
    const entry = entries[0];
    if (!request || !entry || entry.id !== capture.row || entries.length !== 1 || !capture.consume()) return;
    const { recipient, mint, amount = "" } = request;
    if (amount) focusRecipient.current = 0;
    else focusAmount.current = true;
    setEntries(current => current === entries
      ? [{ id: entry.id, recipient, amount, fromPayment: { recipient, mint, amount } }] : current);
  };
  const recipient = payments?.[0];
  const input: TransferInput | null =
    !unavailable && !previous && !storageError && !refreshFailed && !mismatched && !memoError && !capture.value && recipient && payments &&
    asset && holding && key && mayPropose && chain.status === "ready"
      ? { multisig: chain.multisig, vaultIndex, creator: key, asset, balanceRaw: holding.raw,
          ...((broadcast || evidence) && squadron.data ? {
            reviewedVault: holding.balance.owner, minContextSlot: Math.max(squadron.data.slot, evidence?.slot ?? 0),
          } : {}),
          ...(evidence ? { reviewedSource: { address: evidence.address, program: evidence.program } } : {}),
          ...recipient, additional: payments.slice(1), memo }
      : null;
  // Normalized wire amounts can be identical after an edit. Still retire the earlier review.
  const revision = JSON.stringify([entries, metadata, network]);
  const { simulation, again } = useSimulation(rpc, input, revision);
  const checked = simulation.state === "done" ? simulation.check : null;
  const simulated = checked?.verdict === "confirmed";
  const checkedInput = !!input && simulated && simulation.state === "done";
  const ready = checkedInput && !pending;
  const holdsToApprove = me?.vote === true;
  const rent = simulation.state === "done" ? accountRent(simulation.planned, simulation.check) : null;
  const creates = simulation.state === "done" ? simulation.planned.deliveries.filter(d => d.createsAccount).length : 0;
  const preview = previewOf(total && !combinedError ? total : "0", held, asset ?? NATIVE);
  const retry = () => {
    void squadron.refetch();
    void balances.refetch();
    again();
  };
  const addRecipient = () => {
    if (inert || entries.length >= RECIPIENT_LIMIT) return;
    const next = blank(++sequence.current);
    focusRecipient.current = entries.length;
    setEntries(current => current.length < RECIPIENT_LIMIT ? [...current, next] : current);
  };
  const remove = (i: number) => {
    if (inert || entries.length < 2) return;
    focusRecipient.current = Math.min(i, entries.length - 2);
    setEntries(current => current.length < 2 ? current : current.filter(row => row.id !== entries[i]!.id));
  };
  const chooseAsset = (next: string, address: string | undefined) => {
    if (next !== mint || address !== source || !holding) setEntries(current => current.map(row => ({ ...row, amount: "" })));
    setSelection({ mint: next, source: address });
    setPickAsset(false);
  };
  const begin = (alsoApprove: boolean) => {
    setMenuOpen(false);
    if (!ready || !input || simulation.state !== "done" || !rpc || identity.mode !== "wallet" || (alsoApprove && !holdsToApprove)) return;
    setReview({ input, rpc, broadcast, planned: simulation.planned, check: simulation.check, alsoApprove,
      network, walletName: identity.walletName, metadata, routeMultisig: multisig });
  };

  useEffect(() => {
    if (!menuOpen) return;
    if (!ready || !holdsToApprove) { setMenuOpen(false); return; }
    menuItem.current?.focus({ preventScroll: true });
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape") return;
        menuButton.current?.focus();
      } else if (e.target instanceof Element && e.target.closest(".s07-menuwrap")) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
      document.removeEventListener("focusin", close);
    };
  }, [menuOpen, ready, holdsToApprove]);

  const stop =
    identity.mode === "watch" ? `${ADDED.watchOnly} ${ADDED.watchOnlyFix}`
    : identity.mode === "none" ? ADDED.walletNeeded
    : !mayPropose && !loading && !failed ? ADDED.noPermission
    : chain.status === "needsPair" ? ADDED.needSecondEndpoint
    : null;
  const simulationError = mismatched ? "The balance belongs to a different vault. Refresh before reviewing."
    : simulation.state === "stopped"
    ? simulation.reason === "endpoints" ? ADDED.endpointsDisagree : simulation.message
    : checked?.verdict === "contradicted" ? "The simulated balances do not match this transfer. Check the token and recipient."
    : checked?.reason === "insufficientFunds" ? `${vault} needs enough funds for the transfer and any token account rent.`
    : checked?.verdict === "unconfirmed" || simulation.state === "unavailable" ? "We couldn’t verify the transfer. Check the details and try again."
    : null;
  const tag = simulation.state === "running" ? <ToneTag tone="muted" glyph={null}>{ADDED.simulating}</ToneTag>
    : simulated ? <Tag id="simulatedAsVault" />
    : checked?.verdict === "contradicted" ? <Tag id="contradicted" />
    : <Tag id="notSimulated" />;
  const current = !!review && checkedInput && rpc === review.rpc && !!input && plannedFor(review.planned, input) &&
    simulation.planned === review.planned && (!review.alsoApprove || holdsToApprove);
  const split = holding && group && group.accounts > 1;
  const showPicker = rows.length > 1 || blocked.length > 0;
  const unavailableNote = invalidSource ? "Couldn’t verify the associated token account for this vault."
    : draft && group && group.accounts > 1 ? "Assistant drafts can’t use a balance split across multiple token accounts."
    : group ? sourceNote(group, sendLabel(group.asset)) : "";
  const unavailableList = blocked.map(other => (
    <p className="os-t-caption s07-mint" key={other.asset.mint}>
      <strong>{sendLabel(other.asset)} unavailable</strong>
      <bdi className="os-t-mono-small" dir="ltr">{other.asset.mint}</bdi>
      {sourceNote(other, sendLabel(other.asset))}
    </p>
  ));
  const selector = (
    <span data-testid="s07-asset">
      <button type="button" className="s07-select os-press" disabled={inert || !showPicker}
        aria-haspopup="dialog" aria-label={`Choose asset, ${symbol}`} onClick={() => setPickAsset(true)}>
        <span className="os-t-label">{asset ? symbol : <Skel />}</span>
        {showPicker ? <Caret /> : null}
      </button>
    </span>
  );
  const balance = <span className="s07-sub os-t-caption" data-numeric="" data-testid="s07-balance">
    {asset ? `${balanceText(held, asset)} ${split ? "available" : "balance"}` : <Skel />}
  </span>;
  const detail = <>
    {asset?.mint === "SOL" ? (
      <p className="os-t-caption s07-mint" data-testid="s07-spendable">
        {max === "0" ? "All remaining SOL is reserved for rent." : `Max ${shownAmount(max, symbol, asset.decimals)} after the rent reserve`}
      </p>
    ) : asset ? (
      <div className="os-t-caption s07-mint" data-testid="s07-identity">
        <span>{assetIdentity(asset)}</span>
        <bdi className="os-t-mono-small" dir="ltr">{asset.mint}</bdi>
        {split && evidence && (
          <div className="s07-mint" data-testid="s07-source-breakdown">
            <span>{sourceNote(group, symbol)}</span>
            <span>Send from the associated account</span>
            <bdi className="os-t-mono-small" dir="ltr">{evidence.address}</bdi>
          </div>
        )}
      </div>
    ) : null}
    {holding ? <PriceEstimate price={holding.balance.price} amount={total ?? "0"} /> : null}
    {!many && (
      <div className="s07-quick" role="group" aria-label="Share of available balance">
        {(["25", "50", "max"] as const).map(k => (
          <Button key={k} small className="s07-quickbtn" disabled={inert || max === "0"}
            onClick={() => { if (asset) update(entries[0]!.id, row => ({ ...row, amount: quickAmount(k, held, asset) })); }}
            testId={`s07-quick-${k}`}>
            {k === "max" ? "Max" : `${k}%`}
          </Button>
        ))}
      </div>
    )}
  </>;


  return (
    <div className="s07" data-testid="s07" data-state={loading ? "loading" : failed ? "error" : empty ? "empty" : missing ? "missing" : "ready"}>
      <KitStyles />
      <h1 className="os-sr">Send a transfer proposal</h1>
      {draft ? <div className="s07-note s07-note--review s07-draft-copied" data-testid="s07-draft-copied">
        <p className="os-t-body" ref={provenance} tabIndex={-1}>Copied from an assistant draft. Check your changes before reviewing.</p>
        <Button small disabled={!!review || !!pending || !!previous || checking} onClick={fresh} testId="s07-fresh">Start fresh</Button>
      </div> : null}
      {failed ? (
        <div className="s07-note s07-note--stop" role="alert" data-testid="s07-error">
          <p className="os-t-label">Couldn’t load {vault}.</p>
          <p className="os-t-caption"><ReadErrorText error={squadron.error ?? balances.error} fallback={ADDED.loadFailedFix} /></p>
          <Button small onClick={retry} testId="s07-retry">{ADDED.tryAgain}</Button>
        </div>
      ) : null}
      {empty || missing ? (
        <div className="s07-note" role="status" data-testid={empty ? "s07-empty" : "s07-missing"}>
          <p className="os-t-label">{empty ? `No funds to send were found in ${vault}.` :
            staleSource ? "The selected source account is unavailable." :
            needsSelection && !draft ? `Choose a source in ${vault}.` :
            `The selected token is unavailable in ${vault}.`}</p>
          {mint === null && !rows.length ? unavailableList : unavailableNote ? <p className="os-t-caption">{unavailableNote}</p> : null}
          {empty ? <p className="os-t-caption">Receive funds into {vault} first.</p> : rows.length > 0 ?
            <Button small onClick={() => setPickAsset(true)}>{ADDED.pickAsset}</Button> : null}
          {!empty && <Button small onClick={retry} testId="s07-source-refresh">Refresh balances</Button>}
          <Link to={assetsPath} className="os-btn os-btn--small os-btn--secondary">{ADDED.openAssets}</Link>
        </div>
      ) : null}
      {!missing && !loading && !failed && blocked.some(other => other.accounts > 1) ? (
        <p className="s07-note s07-note--review os-t-caption" role="status" data-testid="s07-split-accounts">
          Some tokens are unavailable. Choose an asset to see which accounts hold them.
        </p>
      ) : null}
      {refreshFailed ? (
        <div className="s07-note s07-note--review" role="status" data-testid="s07-stale">
          <p className="os-t-label">{ADDED.refreshFailed}</p>
          <Button small onClick={retry}>{ADDED.tryAgain}</Button>
        </div>
      ) : null}
      {storageError && (
        <div role="alert" className="s07-note s07-note--stop" data-testid="s07-recovery-error">
          <p>{storageError}</p>
          <a className="os-btn os-btn--secondary" href={`/s/${encodeURIComponent(multisig)}/proposals?tab=active`}
            target="_blank" rel="noopener noreferrer">Open proposals in a new tab</a>
          <Button onClick={() => setRecovery(readSubmission(receiptKey))}>Read receipt again</Button>
        </div>
      )}
      {previous || resumeMessage ? (
        <div role="status" className="s07-note s07-note--review" data-testid="s07-recovery">
          <p>{resumeMessage || `Check the status of proposal #${previous?.index} before creating another.`}</p>
          {previous ? <Button small disabled={!rpc || checking} onClick={() => void checkPrevious()}>{checking ? "Checking…" : "Check status"}</Button> : null}
        </div>
      ) : null}
      {pending ? (
        <div className="s07-note s07-note--review" role="status">
          <p>Your previous proposal is awaiting confirmation. Check its status before creating another.</p>
          <Button small onClick={() => setReview(pending.review)} testId="s07-resume">Check status</Button>
        </div>
      ) : null}
      {!failed && !empty && !missing ? (
        <div className="s07-cols">
          <section className="s07-form os-card" aria-label="Transfer details" aria-busy={loading} ref={form}>
            <div className="s07-source" data-testid="s07-vault">
              <h2 className="os-t-label">From {vault}</h2>
              <span className="s07-network os-t-caption">{network}</span>
            </div>
            {many && <div className="s07-shared">
              <div className="s07-topline">{selector}{balance}</div>
              {detail}
              <p className="os-t-caption s07-help">Everyone gets {symbol} in one proposal. Changing the asset clears all amounts.</p>
            </div>}
            {lines.map((line, i) => (
              <PaymentFields key={line.entry.id} row={line} position={i + 1} many={many} scope={scope} inert={inert} symbol={symbol}
                controls={{ asset: selector, balance, detail }} update={change => update(line.entry.id, change)}
                remove={() => remove(i)} mint={asset?.mint} capture={capture} />
            ))}
            {book.state !== "ready" && <p className="s07-help os-t-caption" role="status" data-testid="s07-book-error">
              Saved contacts are unavailable. <Link to="/addressbook">Check the address book</Link>
            </p>}
            <div className="s07-addline">
              {entries.length < RECIPIENT_LIMIT ? (
                <button type="button" className="s07-add os-press os-t-label" onClick={addRecipient} disabled={inert} data-testid="s07-add">
                  <span aria-hidden>+</span> Add recipient
                </button>
              ) : <p className="s07-help os-t-caption" data-testid="s07-limit">Limit of {RECIPIENT_LIMIT} recipients for one proposal.</p>}
              {many && <span className="s07-count os-t-caption" role="status">{entries.length} of {RECIPIENT_LIMIT}</span>}
            </div>
            {combinedError && <p className="s07-msg os-t-caption" role="alert" data-testid="s07-combined-error">{combinedError}</p>}
            <div className="s07-field">
              <label className="os-t-label s07-label" htmlFor={memoId}>{WORDS.memo}</label>
              <div className={`s07-box${memoError ? " has-error" : ""}`}>
                <textarea ref={memoRef} rows={1} id={memoId} className="s07-memo os-t-body" data-testid="s07-memo" placeholder={WORDS.optional}
                  aria-invalid={!!memoError} aria-describedby={memoError ? `${memoId}-error` : undefined}
                  value={memo} disabled={inert} onChange={e => setMemo(e.target.value)} />
              </div>
              {memoError && <p role="alert" className="s07-msg os-t-caption" id={`${memoId}-error`}>{memoError}</p>}
            </div>
          </section>
          <aside className="s07-preview os-card" aria-label={WORDS.preview}>
            <h2 className="os-t-title s07-previewtitle">{WORDS.preview}</h2>
            <dl className="s07-rows">
              <div className="s07-row s07-receives" data-testid="s07-preview-gets">
                <dt className="os-t-body">{many ? `Total for ${entries.length} recipients` : WORDS.gets}</dt>
                <dd className="os-t-label" data-numeric="">{loading ? <Skel /> : asset && total ? shownAmount(total, symbol, asset.decimals) : "—"}</dd>
              </div>
              <div className="s07-row" data-testid="s07-preview-after">
                <dt className="os-t-body">{split ? "Associated account after transfer" : WORDS.after(vault)}{preview.keepsReserve ? <span className="os-t-caption s07-note-line">{WORDS.keeps(`${preview.keepsReserve}${NBSP}SOL`)}</span> : null}</dt>
                <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : asset && total && !combinedError ? shownAmount(preview.after, symbol, asset.decimals) : "—"}</dd>
              </div>
              {rent ? (
                <div className="s07-row" data-testid="s07-preview-account-rent">
                  <dt className="os-t-body">{creates === 1 ? "New token account" : `${creates} new token accounts`}<span className="os-t-caption s07-note-line">Rent paid by {vault}</span></dt>
                  <dd className="os-t-body" data-numeric="">{rent}{NBSP}SOL</dd>
                </div>
              ) : null}
              <div className="s07-row" data-testid="s07-preview-fee">
                <dt className="os-t-body">{WORDS.fee}<span className="os-t-caption s07-note-line">Base fee paid by your wallet</span></dt>
                <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : `${preview.fee}${NBSP}SOL`}</dd>
              </div>
              <div className="s07-row" data-testid="s07-preview-rent">
                <dt className="os-t-body">{WORDS.rent}<span className="os-t-caption s07-note-line">Wallet deposit</span></dt>
                <dd className="os-t-body">{loading ? <Skel /> : "Calculated at review"}</dd>
              </div>
              <div className="s07-row s07-row--tag">
                <dt className="s07-tagcell" data-testid="s07-sim-tag" aria-live="polite">{loading ? <Skel /> : tag}</dt>
                <dd>
                  {(input || mismatched) && simulationError ? <Button small onClick={retry} testId="s07-simulate-again">{WORDS.simulateAgain}</Button> : null}
                </dd>
              </div>
            </dl>
            {simulationError ? <p className="s07-msg os-t-caption" role="alert" data-testid="s07-stop">{simulationError}</p> :
              <p className="os-t-caption s07-help">Members approve the proposal before anyone can execute the transfer.</p>}
            <div className="s07-actions">
              {stop ? (
                <div className="s07-stop" role="status" data-testid="s07-stop">
                  <p className="os-t-caption">{stop}</p>
                  <Button small onClick={chain.status === "needsPair" && mayPropose ? openConnection : openIdentity}>
                    {chain.status === "needsPair" && mayPropose ? "Settings" : identity.mode === "none" ? "Connect" : "Wallet"}
                  </Button>
                </div>
              ) : (
                <div className="s07-split">
                  <Button tone="primary" wide disabled={!ready} onClick={() => begin(false)} testId="s07-create">Review proposal</Button>
                  {holdsToApprove ? (
                    <div className="s07-menuwrap">
                      <button type="button" className="os-btn os-btn--primary s07-chevron" disabled={!ready} ref={menuButton}
                        aria-label={ADDED.moreOptions} aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen(o => !o)}
                        onKeyDown={e => { if (e.key === "ArrowDown") { e.preventDefault(); setMenuOpen(true); } }} data-testid="s07-create-menu">
                        <Caret />
                      </button>
                      {menuOpen && ready ? (
                        <div className="s07-menu" role="menu">
                          <button type="button" role="menuitem" ref={menuItem} className="s07-menuitem os-t-label os-press"
                            onClick={() => begin(true)} data-testid="s07-create-approve">{WORDS.createApprove}</button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
            {identity.mode === "wallet" ? <p className="s07-keyline os-t-mono-small" data-testid="s07-keyline">{WORDS.signsWith(identity.walletName, shortKey(identity.key))}</p> : null}
          </aside>
        </div>
      ) : null}
      <Sheet open={pickAsset} onClose={() => setPickAsset(false)} label={ADDED.pickAsset} title={ADDED.pickAsset} testId="s07-asset-sheet">
        <div className="s07-assets" role="listbox" aria-label={WORDS.asset}>
          {rows.map((r, i) => (
            <button key={`${r.asset.mint}-${i}`} type="button" role="option" aria-selected={r.asset.mint === asset?.mint}
              className="s07-assetrow os-press" onClick={() => chooseAsset(r.asset.mint, r.balance.tokenAccount?.address)}>
              <AssetDisc asset={r.asset} />
              <span className="s07-assetinfo">
                <span className="os-t-label">{balanceText(holdingAmount(r), r.asset)}{multiple.has(r.asset.mint) && " available"}</span>
                {r.asset.mint !== "SOL" && <span className="os-t-caption s07-sub">{assetIdentity(r.asset)}</span>}
                <span className="os-t-mono-small s07-sub">{r.asset.mint === "SOL" ? "Native SOL" : r.asset.mint}</span>
                {multiple.has(r.asset.mint) && <>
                  <span className="os-t-caption">{sourceNote(groups.get(r.asset.mint)!, sendLabel(r.asset))}</span>
                  <span className="os-t-mono-small">{r.balance.tokenAccount?.address}</span>
                </>}
              </span>
            </button>
          ))}
        </div>
        {unavailableList}
      </Sheet>
      {capture.value?.kind === "camera" && <Scanner onClose={capture.cancel} onFound={capture.found} />}
      {request && holding && <PaymentConfirmation terms={request} holding={holding} vault={vault}
        replace={!!(entries[0]?.recipient || entries[0]?.amount)} hasMemo={!!memo} cancel={capture.cancel} copy={copyPayment} />}
      {review ? (
        <CreateSheet onClose={() => setReview(null)} onRefresh={() => { setReview(null); retry(); }}
          current={current} review={review} receiptKey={receiptKey} pending={pending?.entry ?? null}
          onPendingChange={entry => {
            if (!entry) setRecovery(readSubmission(receiptKey));
            setPending(entry ? { review, entry } : null);
          }} />
      ) : null}
    </div>
  );
}
