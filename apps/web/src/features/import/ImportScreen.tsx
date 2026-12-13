import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { forgetSharedReads } from "@opensquadron/solana";
import { Button, Glyph, KitStyles, NBSP, Tag, ToneTag, shortKey } from "@opensquadron/ui-web";
import { useBalances, useSquadron } from "../../data/api/index.ts";
import {
  IdentityControl, Link, navigate, ReadErrorText, useIdentity, useLocation, useOpenConnection,
  useOpenIdentity, useParams, usePushedScreen, useSettings,
} from "../../app/index.ts";
import { useChain } from "../send/chain.ts";
import { networkFee } from "../send/model.ts";
import { readSubmission, recoveryProblem } from "../send/pending.ts";
import { ReceiptError, settleReceipt } from "../send/settlement.ts";
import { SigningNetworkError } from "../../app/cluster.ts";
import { Actions, FullKey, VaultChanges } from "./Details.tsx";
import { ImportSheet } from "./ImportSheet.tsx";
import type { ImportReview } from "./ImportSheet.tsx";
import { MAX_PASTE_CHARS, readPasted, readTransactionFile } from "./parse.ts";
import type { Pasted } from "./parse.ts";
import { AppSwapReview } from "../swap/SiteSwap.tsx";
import { checkRequest, grantCurrent, requestsSwap } from "./request.ts";
import type { AppRequestProps } from "./request.ts";
import { startAnalysis, broadcastPreparedImport, ImportStop, PACKET_DATA_SIZE } from "./plan.ts";
import type { ImportInput } from "./plan.ts";
import { useImportChecks } from "./useImport.ts";
import { showToast } from "./toast.ts";
import { STATES, WORDS } from "./words.ts";
import "./import.css";

const count = (n: number) => n.toLocaleString("en-US");
const bytes = (n: number) => `${count(n)}${NBSP}bytes`;

function Skel({ wide }: { wide?: boolean }) {
  return <span className={wide ? "im-skel im-skel--wide" : "im-skel"} aria-hidden />;
}

function stopWords(stop: ImportStop) {
  switch (stop.code) {
    case "lookupTables": return { title: STATES.lookupTables, fix: stop.message };
    case "outsideSigner": return { title: STATES.outsideSigner, fix: STATES.outsideSignerFix, key: stop.key };
    case "nothingToRun": return { title: STATES.nothingToRun, fix: STATES.nothingToRunFix };
    default: return { title: stop.message, fix: "" };
  }
}

export function ImportScreen() {
  const { multisig = "" } = useParams();
  const { search } = useLocation();
  const { settings } = useSettings();
  const back = `/s/${encodeURIComponent(multisig)}/proposals`;
  const wallet = useMemo(() => <IdentityControl />, []);
  usePushedScreen({ title: WORDS.title, back, backLabel: "Proposals", trailing: wallet });
  const selected = new URLSearchParams(search).getAll("vault");
  const requested = selected[0];
  const base = `/s/${encodeURIComponent(multisig)}/import`;
  if (selected.length > 1 || (requested !== undefined && (!/^(0|[1-9]\d{0,2})$/.test(requested) || Number(requested) > 255)))
    return <div className="im-note im-note--stop" role="alert" data-testid="s14-invalid-selection">
      This link has an invalid vault. <Link to={base} className="os-btn">Choose a vault</Link>
    </div>;
  return <ImportForm key={JSON.stringify([multisig, settings.network])} multisig={multisig}
    network={settings.network === "devnet" ? "Devnet" : "Mainnet"} requested={requested === undefined ? null : Number(requested)} />;
}

type SiteReview = AppRequestProps & { pasted: Extract<Pasted, { kind: "ok" }> };

/** A parent-owned, revocable request. It has no route inputs and no entry point for automatic signing. */
export function AppRequestReview(props: AppRequestProps) {
  const { settings } = useSettings();
  const { multisig, vaultIndex, vaultAddress, transaction, origin } = props;
  const checked = useMemo(() => checkRequest({ multisig, vaultIndex, vaultAddress, transaction, origin }, settings.network),
    [multisig, vaultIndex, vaultAddress, transaction, origin, settings.network]);
  if (!checked.ok) return (
    <section className="im-note im-note--stop" role="alert" data-testid="s14-app-invalid">
      <p className="os-t-label">Can’t review this request</p>
      <p className="os-t-body-small">{checked.message}</p>
      <Button small onClick={props.onReject} testId="s14-decline">Decline</Button>
    </section>
  );
  // Changing any source field unmounts the outstanding wallet prompt, including same-site replacements.
  const { grant } = props;
  const key = JSON.stringify([multisig, vaultIndex, vaultAddress, origin, transaction, grant?.receivedAt]);
  if (requestsSwap(checked.pasted)) {
    if (!grant || !grantCurrent(grant)) return <section className="im-note im-note--stop" role="alert">
      <p>The site connection is no longer active. Reconnect before requesting a swap.</p>
      <Button small onClick={props.onReject}>Decline</Button>
    </section>;
    return <AppSwapReview key={key} {...{ multisig, vaultIndex, vaultAddress, origin, transaction }}
      receivedAt={grant.receivedAt} isCurrent={grant.isCurrent} onResult={props.onResult}
      onReject={() => grant.disconnect()} onSeparate={grant.disconnect} />;
  }
  return <ImportForm key={key}
    multisig={multisig} requested={vaultIndex} network="Mainnet" request={{ ...props, pasted: checked.pasted }} />;
}

function ImportForm({ multisig, network, requested, request }: {
  multisig: string; network: string; requested: number | null; request?: SiteReview;
}) {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const openIdentity = useOpenIdentity();
  const openConnection = useOpenConnection();
  const wallet = useWallet();
  const queries = useQueryClient();
  const squadron = useSquadron({ multisig });
  const vaults = squadron.data?.vaults ?? [];
  const [defaultVault, setDefaultVault] = useState<number>();
  // Pin the first choice. A reordered or refreshed list can never silently retarget a paste.
  const first = vaults[0]?.index;
  useEffect(() => {
    if (defaultVault === undefined && first !== undefined) setDefaultVault(first);
  }, [first, defaultVault]);
  const vaultIndex = requested ?? defaultVault ?? first;
  const vault = vaults.find((v) => v.index === vaultIndex);
  const balances = useBalances({ multisig, vaultIndex: vaultIndex ?? 0 }, { enabled: import.meta.env.DEV && !!vault });
  const key = identity.mode === "wallet" ? identity.key : null;
  const me = squadron.data?.members.find((m) => m.key === key);
  const canSign = wallet.connected && !wallet.disconnecting && wallet.publicKey?.toBase58() === key && !!wallet.signTransaction;
  const walletName = identity.mode === "wallet" ? identity.walletName : "";
  const chain = useChain({ multisig, snapshot: squadron.data, balances: balances.data, key, vaultIndex });
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  const signingMultisig = chain.status === "ready" ? chain.multisig : multisig;
  const waitingChain = import.meta.env.DEV && key !== null && !!vault && chain.status === "pending";
  const failed = squadron.isLoadingError || (import.meta.env.DEV && !!vault && balances.isLoadingError);
  const loading = !failed && (squadron.isPending || (import.meta.env.DEV && !!vault && balances.isPending) || waitingChain);
  const stale = squadron.isRefetchError || (import.meta.env.DEV && balances.isRefetchError);
  const missingVault = !loading && !failed && !vault;
  const differentVault = !!request && !loading && !failed && !!vault && (vault.address !== request.vaultAddress ||
    squadron.data?.multisig !== multisig || signingMultisig !== multisig);
  const [declined, setDeclined] = useState(false);

  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  const [reading, setReading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [review, setReview] = useState<ImportReview | null>(null);
  const receiptKey = `opensquadron.import.pending.v1:${network}:${multisig}`;
  const reader = identity.mode === "none" ? null : identity.key;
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
  const [resuming, setResuming] = useState(false);
  const [status, setStatus] = useState("");
  const resume = useRef<AbortController | null>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const source = useRef(0);
  const textId = useId();
  useLayoutEffect(() => () => { source.current++; }, []);
  // Receipts are public and squadron-scoped. A new wallet or provider pair can
  // start its own lookup, but cannot inherit a result already in flight.
  useLayoutEffect(() => {
    setResuming(false);
    return () => {
      resume.current?.abort();
      resume.current = null;
    };
  }, [settings, identity.mode, reader, wallet.wallet?.adapter, wallet.connected, wallet.disconnecting, wallet.publicKey?.toBase58(),
      receiptKey, previous?.signature, previous?.index, previous?.lastValidBlockHeight]);
  useLayoutEffect(() => { setStatus(""); }, [settings, identity.mode, reader, wallet.wallet?.adapter, receiptKey]);

  function update(value: string) {
    source.current++;
    setReading(false);
    const tooLong = value.length > MAX_PASTE_CHARS;
    // No maxLength. Silently truncating a paste could leave a different, valid transaction.
    setText(tooLong ? "" : value);
    setNotice(tooLong ? "Transaction too long. Paste one transaction of up to 1,232 bytes." : "");
  }

  async function read(selected?: File) {
    const mine = ++source.current;
    setReading(true);
    setNotice("");
    try {
      const value = selected ? await readTransactionFile(selected) : await navigator.clipboard.readText();
      if (mine !== source.current) return;
      update(value);
      if (!value.trim()) setNotice(selected ? "That file is empty." : "The clipboard is empty.");
    } catch {
      if (mine !== source.current) return;
      update("");
      setNotice(selected ? "Choose a binary or text file with one Solana transaction." : "Clipboard unavailable. Paste directly in the transaction field.");
      textarea.current?.focus();
    }
  }

  const pasted = useMemo(() => request?.pasted ?? readPasted(text), [request?.pasted, text]);
  const decoded = useMemo(() => {
    if (pasted.kind !== "ok" || waitingChain || differentVault || !vault || vaultIndex === undefined) return null;
    try {
      return startAnalysis(pasted, signingMultisig, vaultIndex);
    } catch (error) {
      return error instanceof ImportStop ? error : new ImportStop("malformed", "The transaction could not be decoded. Export it again.");
    }
  }, [pasted, signingMultisig, waitingChain, differentVault, vault, vaultIndex]);
  const candidate = decoded instanceof ImportStop ? null : decoded;
  const pending = candidate && "requiresLookup" in candidate ? candidate : null;
  const active = grantCurrent(request?.grant) && !differentVault && !declined && canSign && !!me?.initiate && !loading && !failed && !stale && !reading && !!rpc && !previous && !storageError;
  const reviewedVault = request?.vaultAddress ?? (broadcast ? vault?.address : undefined);
  const input = useMemo<ImportInput | null>(() =>
    candidate && active && key && vaultIndex !== undefined && ("requiresLookup" in candidate || !candidate.restriction)
      ? { multisig: signingMultisig, vaultIndex, creator: key, reviewedVault } : null,
    [candidate, active, key, signingMultisig, vaultIndex, reviewedVault]);
  const { checked, again } = useImportChecks(rpc, input, candidate);
  const done = checked.state === "done" ? checked : null;
  const analysis = candidate && "requiresLookup" in candidate ? done?.planned.analysis : candidate;
  const check = done?.check;
  const confirmed = check?.verdict === "confirmed" && check.scope === "innerAsVault";
  const contradicted = check?.verdict === "contradicted";
  const size = done?.proposalBytes;
  const ready = confirmed && !!input && !!done && size !== null && !!rpc;
  const canApprove = !request && me?.vote === true;
  const simulated = checked.state === "running" ? <ToneTag tone="muted" glyph={null}>{STATES.simulating}</ToneTag>
    : <Tag id={confirmed ? "simulatedAsVault" : contradicted ? "contradicted" : "notSimulated"} />;
  const problem =
    pasted.kind === "bad" ? (pasted.reason === "large" ? { title: STATES.tooLarge, fix: STATES.tooLargeFix }
      : { title: STATES.notTransaction, fix: STATES.notTransactionFix })
    : decoded instanceof ImportStop ? stopWords(decoded)
    : size === null ? { title: STATES.tooLarge, fix: STATES.tooLargeFix }
    : analysis?.restriction ? { title: "Review only", fix: analysis.restriction }
    : checked.state === "stopped" ? { title: checked.reason === "endpoints" ? STATES.endpointsDisagree : checked.message, fix: "" }
    : checked.state === "unavailable" ? { title: "Simulation unavailable", fix: "Check the connection and try again." }
    : null;

  const stop =
    identity.mode === "watch" ? `${STATES.watchOnly} ${STATES.watchOnlyFix}`
    : identity.mode !== "wallet" ? STATES.walletNeeded
    : !canSign ? "Connect a wallet that can sign transactions."
    : !me?.initiate && !loading && !failed ? STATES.noPermission
    : chain.status === "needsPair" ? STATES.needSecondEndpoint
    : null;

  function retry() {
    void squadron.refetch();
    if (import.meta.env.DEV && vault) void balances.refetch();
    again();
  }
  function begin(alsoApprove: boolean) {
    setMenuOpen(false);
    if (!ready || !done || !input || !rpc || (alsoApprove && !canApprove) || pasted.kind !== "ok") return;
    if (readSubmission(receiptKey).kind !== "empty") {
      refreshReceipt();
      return;
    }
    setReview({ rpc, broadcast, input, planned: done.planned, check: done.check, alsoApprove, routeMultisig: multisig,
      network, walletName, signatures: pasted.signatures, ...(request ? { origin: request.origin } : {}) });
  }
  const current = !!review && ready && rpc === review.rpc && broadcast === review.broadcast && input === review.input &&
    review.planned === done?.planned && walletName === review.walletName && (!review.alsoApprove || canApprove);

  function refreshReceipt() {
    setRecovery(readSubmission(receiptKey));
    setStatus("");
  }
  async function resumeStatus() {
    if (!previous || !rpc || resuming || resume.current) return;
    const controller = new AbortController();
    resume.current = controller;
    setResuming(true);
    setStatus("");
    const { signature, lastValidBlockHeight, index } = previous;
    try {
      const active = () => resume.current === controller && !controller.signal.aborted &&
        (!key || (!!wallet.wallet?.adapter.connected && wallet.wallet.adapter.publicKey?.toBase58() === key));
      const outcome = await settleReceipt({
        key: receiptKey, receipt: previous, settings, current: active, resumeOnly: true,
        broadcast: () => broadcastPreparedImport({ rpc, broadcast, signedB64: "", signature, lastValidBlockHeight,
          resumeOnly: true, signal: controller.signal }),
      });
      if (!active()) return;
      if (outcome.state === "confirmed") {
        refreshReceipt();
        forgetSharedReads();
        void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] });
        showToast(WORDS.created(index));
        navigate(`/s/${encodeURIComponent(multisig)}/proposals/${index}`);
      } else if (outcome.state === "expired" || outcome.state === "failed") {
        refreshReceipt();
        setStatus("The last proposal failed or expired. Review the transfer again.");
        again();
      } else setStatus("Confirmation is still pending. Check again shortly.");
    } catch (error) {
      if (controller.signal.aborted) return;
      setRecovery(readSubmission(receiptKey));
      setStatus(error instanceof SigningNetworkError || error instanceof ReceiptError
        ? error.message : "Status unavailable. Check the connection and try again.");
    } finally {
      if (resume.current === controller) {
        setResuming(false);
        resume.current = null;
      }
    }
  }

  useEffect(() => {
    if (!menuOpen) return;
    if (!ready || !canApprove) {
      setMenuOpen(false);
      return;
    }
    item.current?.focus();
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape" && e.key !== "Tab") return;
        if (e.key === "Escape") menu.current?.focus();
      } else if (e.target instanceof Element && e.target.closest(".im-menuwrap")) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen, ready, canApprove]);

  if (declined) return null;
  return (
    <div className="im" data-testid="s14" data-state={loading ? "loading" : failed ? "error" : pasted.kind === "empty" ? "empty" : "ready"}>
      <KitStyles />
      {request && <section className="im-app os-card" data-testid="s14-app" aria-label="App request">
        <div className="im-app-site">
          <span className="os-t-caption">Requested on Mainnet by</span>
          <bdi dir="ltr" className="os-t-label" data-testid="s14-app-origin">{request.origin}</bdi>
        </div>
        <Button small onClick={() => { setDeclined(true); request.onReject(); }} testId="s14-decline">Decline</Button>
        <FullKey label={`Vault ${request.vaultIndex}`} address={request.vaultAddress} />
        <p className="os-t-caption">Your wallet signs only the proposal. The site gets its status and number. Approval and execution are separate.</p>
      </section>}
      {differentVault && <div role="alert" className="im-note im-note--stop" data-testid="s14-app-vault-changed">
        The connected vault doesn’t match the site request. Decline and reconnect the site.
      </div>}
      {failed && <div className="im-note im-note--stop" role="alert" data-testid="s14-error">
        <p className="os-t-label">{STATES.loadFailed}</p>
        <p className="os-t-caption"><ReadErrorText error={squadron.error ?? balances.error} fallback={STATES.loadFailedFix} /></p>
        <Button small onClick={retry} testId="s14-retry">{STATES.tryAgain}</Button>
      </div>}
      {stale && <div className="im-note im-note--review" role="status" data-testid="s14-stale">
        <p className="os-t-label">{STATES.refreshFailed}</p>
        <Button small onClick={retry}>{STATES.tryAgain}</Button>
      </div>}
      {missingVault && <div className="im-note im-note--stop" role="alert" data-testid="s14-unavailable-vault">
        {request ? "The site’s vault is unavailable. Refresh or decline this request." : "The requested vault is unavailable. Choose a listed vault or refresh."}
        <Button small onClick={retry}>{STATES.tryAgain}</Button>
      </div>}
      {storageError && <div className="im-note im-note--stop" role="alert" data-testid="s14-recovery-error">
        <p>{storageError}</p>
        <Button small onClick={refreshReceipt}>{STATES.tryAgain}</Button>
      </div>}
      {previous && <div className="im-note im-note--review" role="status" data-testid="s14-recovery">
        <p className="os-t-label">{request ? "A previous proposal is still pending. Check it separately before reviewing this request." : "Check the last proposal before creating another."}</p>
        <FullKey label={`Proposal #${previous.index} signature`} address={previous.signature} />
        <Button small disabled={!rpc || resuming} onClick={() => void resumeStatus()} testId="s14-resume">
          {resuming ? "Checking…" : "Check status"}
        </Button>
      </div>}
      {status && <p role="status" className="im-note os-t-caption">{status}</p>}

      <div className="im-cols">
        <section className="im-form os-card" aria-label={request ? "Requested transaction" : WORDS.title} aria-busy={loading}>
          {!request && <>
            <div className="im-source">
              <label className="os-t-label">From
                <select aria-label="Source vault" className="im-vault os-t-label" data-testid="s14-vault"
                  value={vault?.index ?? ""} disabled={loading || !vaults.length}
                  onChange={(event) => { update(text); navigate(`/s/${encodeURIComponent(multisig)}/import?vault=${event.target.value}`); }}>
                  {!vault && <option value="" disabled>Choose vault</option>}
                  {vaults.map((v) => <option key={v.index} value={v.index}>Vault {v.index}</option>)}
                </select>
              </label>
              <ToneTag tone="muted" glyph={null}>{network}</ToneTag>
            </div>
            <div className="im-field">
              <label className="os-t-placard im-label" htmlFor={textId}>{WORDS.transaction}</label>
              <div className={`im-box${pasted.kind === "bad" || notice ? " has-error" : ""}`}>
                <textarea id={textId} ref={textarea} className="im-paste os-t-mono-small" data-testid="s14-text" rows={5}
                  spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" placeholder={WORDS.placeholder}
                  value={text} aria-invalid={pasted.kind === "bad" || !!notice}
                  aria-describedby={`${textId}-help`} onChange={(e) => update(e.target.value)} />
              </div>
              <div className="im-fieldfoot">
                <p className="im-format os-t-mono-small" data-testid="s14-format">
                  {pasted.kind === "ok" ? `${pasted.format === "base58" ? "Base58" : "Base64"}${NBSP}${bytes(pasted.bytes.length)}` : null}
                </p>
                <div className="im-tools">
                  <input hidden type="file" ref={file} data-testid="s14-file" accept=".bin,.tx,.txt,.base58,.base64,application/octet-stream,text/plain"
                    onChange={(e) => {
                      const selected = e.target.files?.[0];
                      e.target.value = "";
                      if (selected) void read(selected);
                    }} />
                  <Button small onClick={() => file.current?.click()} testId="s14-open">Open file</Button>
                  <Button small onClick={() => void read()} testId="s14-paste">{WORDS.paste}</Button>
                  <Button small disabled={!reading && !notice && !text} onClick={() => { update(""); textarea.current?.focus(); }} testId="s14-clear">{WORDS.clear}</Button>
                </div>
              </div>
              <p className="os-t-caption im-aside" id={`${textId}-help`}>One transaction · Base58, base64 or binary · 1,232 bytes max. Decoded on this device.</p>
              {notice && <p className="im-msg os-t-caption" role="alert" data-testid="s14-input-error">{notice}</p>}
            </div>
          </>}
          {problem && (
            <div className="im-note im-note--stop" role="alert" data-testid="s14-problem">
              <p className="os-t-label">{problem.title}</p>
              {problem.fix && <p className="os-t-caption">{problem.fix}</p>}
              {problem.key && <p className="os-t-mono-small im-raw" data-testid="s14-problem-key">{problem.key}</p>}
            </div>
          )}
          {pasted.kind === "empty" && !notice && <div className="im-empty" role="status" data-testid="s14-empty">
            <Glyph name="down" />
            <div><p className="os-t-label">{STATES.emptyTitle}</p><p className="os-t-caption">{STATES.emptyFix}</p></div>
          </div>}
          {pending && !problem && !analysis && <p className="im-note os-t-caption" role="status" data-testid="s14-lookup-wait">
            {checked.state === "running" ? "Verifying lookup tables and payments with both RPC providers…"
              : "These addresses need verification. Connect a proposing wallet and two RPC providers to review them."}
          </p>}
          {analysis && pasted.kind === "ok" && <div className="im-does" aria-live="polite" data-testid="s14-does">
            <h2 className="os-t-label im-label">{WORDS.whatItDoes}</h2>
            <Actions analysis={analysis} planned={done?.planned} check={check} tooLarge={size === null} compressed={done?.compressed} signatures={pasted.signatures} />
            {(analysis.restriction || (check && !confirmed)) && <p className="im-aside os-t-caption" data-testid="s14-unmeasured">{WORDS.unmeasured}</p>}
            {check && !confirmed && <div className="im-note im-note--stop" role="alert" data-testid="s14-simfailed">
              <p className="os-t-label">{STATES.simulationFailed}</p>
              <p className="os-t-caption">{contradicted ? STATES.contradictedFix : check.reason === "insufficientFunds" ? STATES.noFunds : STATES.refused}</p>
            </div>}
          </div>}
        </section>
        <aside className="im-preview os-card" aria-label={WORDS.preview}>
          <h2 className="os-t-title im-previewtitle">{WORDS.preview}</h2>
          {!request && vault && <FullKey label={`Vault ${vault.index}`} address={analysis?.vault ?? vault.address} />}
          {done && <VaultChanges planned={done.planned} check={done.check} />}
          <dl className="im-rows">
            <div className="im-row" data-testid="s14-preview-fee">
              <dt className="os-t-body">{WORDS.fee}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : done?.proposalRent ? `${networkFee(done.priorityFee)}${NBSP}SOL` : "—"}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-rent">
              <dt className="os-t-body">{WORDS.rent}{done?.proposalRent && <span className="os-t-caption im-note-line">{WORDS.rentNote}</span>}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : done?.proposalRent ? `${done.proposalRent}${NBSP}SOL` : "—"}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-pasted">
              <dt className="os-t-body">{request ? "Requested transaction" : WORDS.pasted}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : pasted.kind === "ok" ? bytes(pasted.bytes.length) : "—"}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-size">
              <dt className="os-t-body">{WORDS.proposalSize}</dt>
              <dd className="os-t-body" data-numeric="">
                {loading || checked.state === "running" ? <Skel wide /> : size === undefined ? "—"
                  : size === null ? <span className="im-over">{`> ${bytes(PACKET_DATA_SIZE)}`}</span> : WORDS.of(count(size), bytes(PACKET_DATA_SIZE))}
              </dd>
            </div>
            <div className="im-row im-row--tag">
              <dt className="im-tagcell" aria-live="polite" data-testid="s14-sim-tag">{loading ? <Skel /> : simulated}</dt>
              <dd>{input && checked.state !== "running" && !confirmed &&
                <Button small onClick={again} testId="s14-simulate-again">{WORDS.simulateAgain}</Button>}</dd>
            </div>
          </dl>
          <div className="im-actions-dock">
            {stop ? (
              <div className="im-stop os-t-caption" role="status" data-testid="s14-stop">
                <span>{stop}</span>
                {chain.status === "needsPair" && canSign && me?.initiate
                  ? <Button small onClick={openConnection}>Connection</Button>
                  : <Button small onClick={openIdentity}>{canSign ? "Switch wallet" : "Connect"}</Button>}
              </div>
            ) : (
              <div className="im-split">
                <Button tone="primary" wide disabled={!ready} onClick={() => begin(false)} testId="s14-create">{WORDS.review}</Button>
                {canApprove && <div className="im-menuwrap">
                  <button type="button" ref={menu} className="os-btn os-btn--primary im-chevron" disabled={!ready}
                    aria-label={STATES.moreOptions} aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((o) => !o)}
                    onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); setMenuOpen(true); } }} data-testid="s14-create-menu">
                    <Glyph name="down" />
                  </button>
                  {menuOpen && <div className="im-menu" role="menu">
                    <button type="button" ref={item} role="menuitem" className="im-menuitem os-t-label os-press"
                      onClick={() => { menu.current?.focus(); begin(true); }} data-testid="s14-create-approve">{WORDS.createApprove}</button>
                  </div>}
                </div>}
              </div>
            )}
          </div>
          {key && <p className="im-keyline os-t-mono-small" data-testid="s14-keyline">{WORDS.signsWith(walletName, shortKey(key))}</p>}
        </aside>
      </div>
      {review && <ImportSheet onClose={() => setReview(null)} onRefresh={retry} review={review} current={current} receiptKey={receiptKey} onPendingChange={refreshReceipt} grant={request?.grant} onResult={request?.onResult} />}
    </div>
  );
}
