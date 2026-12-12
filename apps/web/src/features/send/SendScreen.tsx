/** S07 Send. The form is editable. A review and any unconfirmed signature keep their own exact context. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { Button, KitStyles, NBSP, SourceChip, Tag, ToneTag, shortKey, usd, Sheet } from "@opensquadron/ui-web";
import type { AssetRef, ValuedBalance } from "@opensquadron/contracts";
import { PRICE_FRESH_MS, outdated, positive } from "../../data/market/prices.ts";
import { useSquadron, useBalances, useProposals } from "../../data/api/index.ts";
import {
  IdentityControl, Link, navigate, ReadErrorText, useIdentity, useLocation, useOpenConnection, useOpenIdentity,
  useParams, usePushedScreen, useSettings,
} from "../../app/index.ts";
import { useAddressBook } from "../addressbook/store.ts";
import { contactsOf } from "./addressbook.ts";
import { useChain } from "./chain.ts";
import { CreateSheet } from "./CreateSheet.tsx";
import type { Review } from "./CreateSheet.tsx";
import { forgetSubmission, readSubmission, recoveryProblem, submissionKey } from "./pending.ts";
import { accountRent, broadcastPreparedTransfer, plannedFor } from "./engine.ts";
import type { PendingSend, TransferInput } from "./engine.ts";
import { Caret, PasteIcon, ScanIcon } from "./icons.tsx";
import {
  assetIdentity, balanceText, holdingAmount, transferSources, knownRecipients, labelOf, previewOf, quickAmount, readAmount, readRecipient,
  sendLabel, sendSelection, shownAmount, suggest, valueUsd,
} from "./model.ts";
import type { QuickKey } from "./model.ts";
import { canScan, Scanner } from "./Scanner.tsx";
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

function useAutosize(value: string) {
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
  }, [value]);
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

/** The shell owns the back button and tab bar. Never cover tabs with the phone review button. */
export function SendScreen() {
  const { multisig = "" } = useParams();
  const { settings } = useSettings();
  const assetsPath = `/s/${encodeURIComponent(multisig)}/assets`;
  const wallet = useMemo(() => <IdentityControl />, []);
  usePushedScreen({ title: WORDS.send, back: assetsPath, backLabel: "Assets", trailing: wallet });
  return <SendEntry key={multisig} multisig={multisig} assetsPath={assetsPath}
    network={settings.network === "devnet" ? "Devnet" : "Mainnet"} />;
}

type Handoff =
  | { step: "ordinary" | "changed" }
  | { step: "preview"; hash: string; search: string; network: string; draft: DraftCheck }
  | { step: "copied"; terms: TransferTerms; network: string };

function SendEntry({ multisig, assetsPath, network }: { multisig: string; assetsPath: string; network: string }) {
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
  if (changed || handoff.step === "changed") return <DraftStop problem={changedDraft} fresh={fresh} />;
  if (handoff.step === "preview") return "problem" in handoff.draft ?
    <DraftStop problem={handoff.draft.problem} fresh={fresh} /> :
    <DraftPreview draft={handoff.draft} hash={hash} path={pathname} network={network} copy={finish} fresh={fresh} />;

  const draft = handoff.step === "copied" ? handoff.terms : null;
  const selection = draft ? { vaultIndex: draft.vaultIndex, mint: draft.mint, recipient: draft.to } : sendSelection(search);
  if (!selection) return (
    <section className="s07-note s07-note--stop" role="alert" data-testid="s07-invalid-selection">
      <p>This link contains an invalid or repeated recipient, vault or token. Choose the details again in Assets.</p>
      <Link to={assetsPath} className="os-btn os-btn--secondary">{ADDED.openAssets}</Link>
    </section>
  );
  return <TransferForm key={JSON.stringify([multisig, selection, network, handoff.step])} multisig={multisig} assetsPath={assetsPath}
    vaultIndex={selection.vaultIndex} initialMint={selection.mint} initialRecipient={selection.recipient ?? ""} network={network}
    draft={draft} fresh={fresh} />;
}

function TransferForm({ multisig, assetsPath, vaultIndex, initialMint, initialRecipient, network, draft, fresh }: {
  multisig: string; assetsPath: string; vaultIndex: number; initialMint: string | null; initialRecipient: string; network: string;
  draft: TransferTerms | null; fresh: () => void;
}) {
  const vault = `Vault ${vaultIndex}`;
  const { identity } = useIdentity();
  const wallet = useWallet();
  const openIdentity = useOpenIdentity();
  const openConnection = useOpenConnection();
  const squadron = useSquadron({ multisig });
  const balances = useBalances({ multisig, vaultIndex });
  const key = identity.mode === "wallet" ? identity.key : null;
  const { rows, multiple } = useMemo(() => transferSources(balances.data ?? [], vaultIndex), [balances.data, vaultIndex]);
  // Pin the first selection. A price refresh may reorder rows, or a balance may disappear.
  const [mint, setMint] = useState(initialMint);
  const holding = mint === null ? rows[0] : rows.find(row => row.asset.mint === mint);
  const asset = holding?.asset;
  useLayoutEffect(() => {
    if (mint === null && asset) setMint(asset.mint);
  }, [asset, mint]);
  const held = holding ? holdingAmount(holding) : "0";
  const symbol = asset ? sendLabel(asset) : "";
  const max = asset ? quickAmount("max", held, asset) : "0";

  const [amountText, setAmountText] = useState(draft?.amount ?? "");
  const [recipientText, setRecipientText] = useState(initialRecipient);
  const [fromLink, setFromLink] = useState(initialRecipient !== "");
  const [picked, setPicked] = useState<{ address: string; label: string; scope: string } | null>(null);
  const [contactNotice, setContactNotice] = useState(false);
  const [memo, setMemo] = useState(draft?.memo ?? "");
  const provenance = useRef<HTMLParagraphElement | null>(null);
  useLayoutEffect(() => { provenance.current?.focus(); }, []);
  const [pasteError, setPasteError] = useState(false);
  const [pickAsset, setPickAsset] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const receiptKey = submissionKey(network, multisig);
  const [recovery, setRecovery] = useState(() => readSubmission(receiptKey));
  const previous = recovery.kind === "pending" ? recovery.receipt : null;
  const storageError = recoveryProblem(recovery);
  useEffect(() => {
    const update = (event: StorageEvent) => {
      if (event.key === receiptKey || event.key === null) setRecovery(readSubmission(receiptKey));
    };
    window.addEventListener("storage", update);
    return () => window.removeEventListener("storage", update);
  }, [receiptKey]);
  const [resumeMessage, setResumeMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const resumeAbort = useRef<AbortController | null>(null);
  useEffect(() => () => resumeAbort.current?.abort(), []);
  const [pending, setPending] = useState<{ review: Review; entry: PendingSend } | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuItem = useRef<HTMLButtonElement>(null);
  const amountId = useId();
  const recipientId = useId();
  const memoId = useId();
  const areaRef = useAutosize(recipientText);
  const pasteRun = useRef(0);
  const amount = readAmount(amountText, held, asset);
  const recipient = readRecipient(recipientText);
  const members = squadron.data?.members ?? [];
  const me = members.find(m => m.key === key);
  const { book, scope } = useAddressBook();
  const contacts = useMemo(() => contactsOf(book.state === "ready" ? book.entries : [], members, key), [members, key, book]);
  const changedContact = !!picked && (picked.scope !== scope || book.state !== "ready" ||
    !book.entries.some((entry) => entry.address === picked.address && entry.label === picked.label));
  // A saved label is a shortcut, never a live redirect to a newly edited address.
  useLayoutEffect(() => {
    if (!changedContact) return;
    pasteRun.current++;
    setPicked(null);
    setRecipientText("");
    setContactNotice(true);
  }, [changedContact]);
  const suggestions = suggest(contacts, recipientText);
  const proposals = useProposals({ multisig }, { enabled: recipient.kind === "ok" });
  const knownTo = useMemo(() => {
    // Any member may propose a payment. An unexecuted proposal is not payment history.
    const prior = (proposals.data ?? []).filter(p => p.status === "executed" && !p.stale)
      .flatMap(p => p.actions.flatMap(a => (a.kind === "transfer" ? [a.to] : [])));
    return knownRecipients(contacts, prior);
  }, [contacts, proposals.data]);
  const isNew = recipient.kind === "ok" && !knownTo.has(recipient.address) &&
    (!asset || asset.mint === "SOL" || ![TOKEN_PROGRAM, TOKEN_2022_PROGRAM].some(program =>
      knownTo.has(associatedTokenAddress(recipient.address, asset.mint, program))));
  const label = recipient.kind === "ok" ? labelOf(contacts, recipient.address) : null;
  const loading = squadron.isPending || balances.isPending;
  const failed = (squadron.isError && !squadron.data) || (balances.isError && !balances.data);
  const empty = !loading && !failed && rows.length === 0 && multiple.size === 0;
  const splitSource = mint === null ? multiple.size > 0 && rows.length === 0 : multiple.has(mint);
  const missing = !empty && !loading && !failed && !holding;
  const refreshFailed = !failed && (squadron.isRefetchError || balances.isRefetchError);
  const unavailable = loading || failed || empty || missing;
  const inert = unavailable || pending !== null || previous !== null;
  const chain = useChain({ multisig, snapshot: squadron.data, balances: balances.data, key, vaultIndex });
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  const checkPrevious = async () => {
    if (!previous || !rpc || checking) return;
    const abort = new AbortController();
    resumeAbort.current = abort;
    setChecking(true);
    setResumeMessage("");
    try {
      const result = await broadcastPreparedTransfer({
        rpc, broadcast, resumeOnly: true, signedB64: "", signature: previous.signature,
        lastValidBlockHeight: previous.lastValidBlockHeight, signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      if (result.state === "confirmed" || result.state === "failed" || result.state === "expired") {
        forgetSubmission(receiptKey, previous.signature);
        setRecovery(readSubmission(receiptKey));
        if (result.state === "confirmed") navigate(`/s/${encodeURIComponent(multisig)}/proposals/${previous.index}`);
        else setResumeMessage("The previous proposal failed or expired. Review the transfer before trying again.");
      } else setResumeMessage("Confirmation is still pending. Check again before creating another proposal.");
    } catch {
      if (!abort.signal.aborted) setResumeMessage("Couldn’t verify the previous proposal. Check again when connected.");
    } finally {
      if (!abort.signal.aborted) setChecking(false);
    }
  };
  const vaultAddress = squadron.data?.vaults.find(v => v.index === vaultIndex)?.address;
  const selfTransfer = recipient.kind === "ok" && (recipient.address === vaultAddress || recipient.address === multisig);
  const mayPropose = me?.initiate === true && wallet.connected && !!wallet.signTransaction;
  const input: TransferInput | null =
    !unavailable && !previous && !storageError && !refreshFailed && !changedContact && !selfTransfer && !pasteError && amount.kind === "ok" && recipient.kind === "ok" &&
    asset && holding && key && mayPropose && chain.status === "ready"
      ? { multisig: chain.multisig, vaultIndex, creator: key, asset, balanceRaw: holding.raw,
          ...(broadcast ? { reviewedVault: holding.balance.owner } : {}), amount: amount.value, recipient: recipient.address, memo }
      : null;
  const { simulation, again } = useSimulation(rpc, input);
  const checked = simulation.state === "done" ? simulation.check : null;
  const simulated = checked?.verdict === "confirmed";
  const checkedInput = !!input && simulated && simulation.state === "done";
  const ready = checkedInput && !pending;
  const holdsToApprove = me?.vote === true;
  const rent = simulation.state === "done" ? accountRent(simulation.planned, simulation.check) : null;
  const preview = previewOf(amount.kind === "ok" ? amount.value : "0", held, asset ?? NATIVE);
  const amountMessage =
    amount.kind === "over" ? WORDS.overBalance(vault)
    : amount.kind === "zero" ? WORDS.zeroAmount
    : amount.kind === "invalid" ? "Use digits and a decimal point, without grouping separators."
    : amount.kind === "precision" ? asset?.decimals ? `Use at most ${asset.decimals} decimal places.` : "This token only allows whole amounts."
    : amount.kind === "reserve" ? max === "0" ? "Add SOL to cover rent before sending." : "Leave 0.00089088 SOL for rent. Choose Max to keep the reserve."
    : undefined;
  const recipientMessage = pasteError ? "Clipboard unavailable. Paste the address into this field."
    : contactNotice ? "The saved contact changed. Choose the address again."
    : selfTransfer ? "Choose a different wallet or vault."
    : recipient.kind === "bad" && !suggestions.length ? WORDS.badAddress : undefined;

  const retry = () => {
    void squadron.refetch();
    void balances.refetch();
    again();
  };
  const setRecipient = useCallback((value: string) => {
    pasteRun.current++;
    setPasteError(false);
    setFromLink(false);
    setPicked(null);
    setContactNotice(false);
    setRecipientText(value);
  }, []);
  const scanned = useCallback((address: string) => {
    setRecipient(address);
    setScanning(false);
  }, [setRecipient]);
  const paste = async () => {
    const run = ++pasteRun.current;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (run === pasteRun.current) setRecipient(text);
    } catch {
      if (run === pasteRun.current) {
        setPasteError(true);
        areaRef.current?.focus();
      }
    }
  };
  const chooseAsset = (next: string) => {
    if (next !== mint) setAmountText("");
    setMint(next);
    setPickAsset(false);
  };
  const pickQuick = (k: QuickKey) => {
    if (asset) setAmountText(quickAmount(k, held, asset));
  };
  const begin = (alsoApprove: boolean) => {
    setMenuOpen(false);
    if (!ready || !input || simulation.state !== "done" || !rpc || identity.mode !== "wallet" || (alsoApprove && !holdsToApprove)) return;
    pasteRun.current++;
    setReview({ input, rpc, broadcast, planned: simulation.planned, check: simulation.check, alsoApprove,
      network, walletName: identity.walletName, recipientName: label, newRecipient: isNew, routeMultisig: multisig });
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
  const simulationError = simulation.state === "stopped"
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
    review.recipientName === label && review.newRecipient === isNew && (!review.alsoApprove || holdsToApprove);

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
          <p className="os-t-label">{empty ? `${vault} has no funds to send.` :
            splitSource ? `This balance is split across multiple token accounts in ${vault}.` :
            `The selected token is unavailable in ${vault}.`}</p>
          {splitSource ? <p className="os-t-caption">Send requires one funded source account per token.</p> : null}
          {empty ? <p className="os-t-caption">Receive funds into {vault} first.</p> : rows.length > 0 ?
            <Button small onClick={() => setPickAsset(true)}>{ADDED.pickAsset}</Button> : null}
          <Link to={assetsPath} className="os-btn os-btn--small os-btn--secondary">{ADDED.openAssets}</Link>
        </div>
      ) : null}
      {!missing && !loading && !failed && multiple.size > 0 ? (
        <p className="s07-note s07-note--review os-t-caption" role="status" data-testid="s07-split-accounts">
          Tokens held across multiple funded accounts are unavailable for this transfer.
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
          <Button small onClick={() => setRecovery(readSubmission(receiptKey))}>Try again</Button>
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
          <section className="s07-form os-card" aria-label="Transfer details" aria-busy={loading}>
            <div className="s07-source" data-testid="s07-vault">
              <h2 className="os-t-label">From {vault}</h2>
              <span className="s07-network os-t-caption">{network}</span>
            </div>
            <div className="s07-field" data-testid="s07-amount-field">
              <div className="s07-topline">
                <label className="os-t-label" htmlFor={amountId}>{WORDS.amount}</label>
                <span className="s07-sub os-t-caption" data-numeric="" data-testid="s07-balance">
                  {asset ? `${balanceText(held, asset)} balance` : <Skel />}
                </span>
              </div>
              <div className={`s07-box s07-amountbox${amountMessage ? " has-error" : ""}`}>
                <input id={amountId} className="s07-amount os-t-display" data-long={amountText.length > 8 || undefined}
                  data-testid="s07-amount" inputMode="decimal" autoComplete="off" placeholder="0" value={amountText}
                  disabled={inert} aria-invalid={!!amountMessage} aria-describedby={amountMessage ? `${amountId}-error` : undefined}
                  onChange={e => setAmountText(e.target.value)}
                  onPaste={e => {
                    // A single-line browser input would silently concatenate separate lines.
                    const value = e.clipboardData.getData("text").trim();
                    if (/[\r\n]/.test(value)) { e.preventDefault(); setAmountText(value.replace(/[\r\n]+/g, " ")); }
                  }}
                />
                <span data-testid="s07-asset">
                  <button type="button" className="s07-select os-press" disabled={inert || rows.length < 2}
                    aria-haspopup="dialog" aria-label={`Choose asset, ${symbol}`} onClick={() => setPickAsset(true)}>
                    <span className="os-t-label">{asset ? symbol : <Skel />}</span>
                    {rows.length > 1 ? <Caret /> : null}
                  </button>
                </span>
              </div>
              {amountMessage ? <p className="s07-msg os-t-caption" role="alert" id={`${amountId}-error`}>{amountMessage}</p> : null}
              {asset?.mint === "SOL" ? (
                <p className="os-t-caption s07-mint" data-testid="s07-spendable">
                  {max === "0" ? "All remaining SOL is reserved for rent." : `Max ${shownAmount(max, symbol, asset.decimals)} after the rent reserve`}
                </p>
              ) : asset ? (
                <div className="os-t-caption s07-mint" data-testid="s07-identity">
                  <span>{assetIdentity(asset)}</span>
                  <bdi className="os-t-mono-small" dir="ltr">{asset.mint}</bdi>
                </div>
              ) : null}
              {holding ? <PriceEstimate price={holding.balance.price} amount={amount.kind === "ok" || amount.kind === "over" ? amount.value : "0"} /> : null}
              <div className="s07-quick" role="group" aria-label="Share of available balance">
                {(["25", "50", "max"] as const).map(k => (
                  <Button key={k} small className="s07-quickbtn" disabled={inert || max === "0"} onClick={() => pickQuick(k)} testId={`s07-quick-${k}`}>
                    {k === "max" ? "Max" : `${k}%`}
                  </Button>
                ))}
              </div>
            </div>
            <div className="s07-field" data-testid="s07-recipient-field">
              <label className="os-t-label s07-label" htmlFor={recipientId}>{WORDS.recipient}</label>
              <div className={`s07-box s07-recipientbox${recipientMessage ? " has-error" : ""}`}>
                <textarea id={recipientId} ref={areaRef} rows={1} className="s07-recipient os-t-mono" data-testid="s07-recipient"
                  spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" dir="ltr" placeholder="Address or contact"
                  value={recipientText} disabled={inert} aria-invalid={!!recipientMessage}
                  aria-describedby={recipientMessage ? `${recipientId}-error` : undefined}
                  onChange={e => setRecipient(e.target.value)} />
                <div className="s07-tools">
                  <ToolButton label={WORDS.paste} onClick={() => void paste()} disabled={inert} testId="s07-paste"><PasteIcon /></ToolButton>
                  {canScan() ? <ToolButton label={WORDS.scan} onClick={() => setScanning(true)} disabled={inert} testId="s07-scan"><ScanIcon /></ToolButton> : null}
                </div>
              </div>
              {recipientMessage ? <p className="s07-msg os-t-caption" role="alert" id={`${recipientId}-error`}>{recipientMessage}</p> : null}
              {book.state !== "ready" && <p className="s07-help os-t-caption" role="status" data-testid="s07-book-error">
                Saved contacts are unavailable. <Link to="/addressbook">Check the address book</Link>
              </p>}
              {recipient.kind === "ok" && !selfTransfer ? (
                <div className="s07-resolved os-t-caption">
                  {label !== null ? <bdi data-testid="s07-label">{label}</bdi> : null}
                  {isNew && <ToneTag tone="review" testId="s07-new">{WORDS.newRecipient}</ToneTag>}
                  {fromLink ? <span data-testid="s07-linked-recipient">Address from a link. Verify the full address.</span>
                    : isNew ? "Verify the full address." : null}
                </div>
              ) : null}
              {recipient.kind !== "ok" && suggestions.length > 0 && !inert ? (
                <div className="s07-book" role="group" aria-label={WORDS.addressBook}>
                  {suggestions.map(c => (
                    <button key={c.address} type="button" className="s07-contact os-press" onClick={() => {
                      setRecipient(c.address);
                      if (c.from === "book") setPicked({ address: c.address, label: c.label, scope });
                    }}>
                      <bdi className="os-t-label">{c.label}</bdi>
                      <span className="os-t-mono-small s07-contactkey">{shortKey(c.address)}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="s07-field">
              <label className="os-t-label s07-label" htmlFor={memoId}>{WORDS.memo}</label>
              <div className="s07-box">
                <input id={memoId} className="s07-memo os-t-body" data-testid="s07-memo" maxLength={64} placeholder={WORDS.optional}
                  value={memo} disabled={inert} onChange={e => setMemo(e.target.value)} />
              </div>
            </div>
          </section>
          <aside className="s07-preview os-card" aria-label={WORDS.preview}>
            <h2 className="os-t-title s07-previewtitle">{WORDS.preview}</h2>
            <dl className="s07-rows">
              <div className="s07-row s07-receives" data-testid="s07-preview-gets">
                <dt className="os-t-body">{WORDS.gets}</dt>
                <dd className="os-t-label" data-numeric="">{loading ? <Skel /> : asset && amount.kind === "ok" ? shownAmount(preview.gets, symbol, asset.decimals) : "—"}</dd>
              </div>
              <div className="s07-row" data-testid="s07-preview-after">
                <dt className="os-t-body">{WORDS.after(vault)}{preview.keepsReserve ? <span className="os-t-caption s07-note-line">{WORDS.keeps(`${preview.keepsReserve}${NBSP}SOL`)}</span> : null}</dt>
                <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : asset && amount.kind === "ok" ? shownAmount(preview.after, symbol, asset.decimals) : "—"}</dd>
              </div>
              {rent ? (
                <div className="s07-row" data-testid="s07-preview-account-rent">
                  <dt className="os-t-body">New token account<span className="os-t-caption s07-note-line">Rent paid by {vault}</span></dt>
                  <dd className="os-t-body" data-numeric="">{rent}{NBSP}SOL</dd>
                </div>
              ) : null}
              <div className="s07-row" data-testid="s07-preview-fee">
                <dt className="os-t-body">{WORDS.fee}<span className="os-t-caption s07-note-line">Base fee paid by your wallet</span></dt>
                <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : `${preview.fee}${NBSP}SOL`}</dd>
              </div>
              <div className="s07-row" data-testid="s07-preview-rent">
                <dt className="os-t-body">{WORDS.rent}<span className="os-t-caption s07-note-line">Estimated wallet deposit</span></dt>
                <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : `≈${NBSP}${preview.rent}${NBSP}SOL`}</dd>
              </div>
              <div className="s07-row s07-row--tag">
                <dt className="s07-tagcell" data-testid="s07-sim-tag" aria-live="polite">{loading ? <Skel /> : tag}</dt>
                <dd>
                  {input && simulationError ? <Button small onClick={retry} testId="s07-simulate-again">{WORDS.simulateAgain}</Button> : null}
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
              className="s07-assetrow os-press" onClick={() => chooseAsset(r.asset.mint)}>
              <AssetDisc asset={r.asset} />
              <span className="s07-assetinfo">
                <span className="os-t-label">{balanceText(holdingAmount(r), r.asset)}</span>
                {r.asset.mint !== "SOL" && <span className="os-t-caption s07-sub">{assetIdentity(r.asset)}</span>}
                <span className="os-t-mono-small s07-sub">{r.asset.mint === "SOL" ? "Native SOL" : r.asset.mint}</span>
              </span>
            </button>
          ))}
        </div>
      </Sheet>
      <Scanner open={scanning} onClose={() => setScanning(false)} onFound={scanned} />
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
