/**
 * The signing step for a create proposal, until S11 (WEB-07) takes the create purpose over.
 *
 * Order, which is the signing rule of PLAN section 3.3: the proposal transaction is built on this
 * device, `verifyPrepared` checks it against what the form showed, the bytes are decoded again and
 * must be the entered transfer, and only then does the hold unlock. The wallet is asked after the
 * hold, for exactly those bytes; what it returns must carry the same message.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { forgetSharedReads } from "@opensquadron/solana";
import { readSubmission, RECEIPT_REQUIRED, reserveSubmission, transferReceipt } from "./pending.ts";
import { clearReceipt, matchSubmission, ReceiptError, settleReceipt } from "./settlement.ts";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe } from "@opensquadron/decode";
import { Sheet, Tag, shortKey, NBSP } from "@opensquadron/ui-web";
import type { SimulationCheck } from "@opensquadron/contracts";
import { navigate, readErrorLine, useSettings } from "../../app/index.ts";
import { sameConnection, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { fromRaw, sum } from "@opensquadron/risk";
import { BROADCAST_EXPIRED_MESSAGE } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import {
  accountRent, broadcastPreparedTransfer, carriedTransfers, isEndpointMismatch, prepareCreate, recheckForWallet, SendStop, toTransaction, verifiedReply,
} from "./engine.ts";
import type { DeviceRpc, PendingSend, PlannedTransfer, PreparedTransfer as Prepared, TransferInput } from "./engine.ts";
import { assetIdentity, networkFee, sendLabel, shownAmount } from "./model.ts";
import type { RecipientInfo } from "./payments.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { showToast } from "./toast.ts";
import { ADDED, WORDS } from "./words.ts";

export type SignedTransfer = Pick<PendingSend<Prepared>, "value" | "signature">;

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared }
  | { at: "stopped"; message: string }
  | { at: "rechecking"; value: Prepared }
  | { at: "wallet"; value: Prepared }
  | { at: "sending"; value: Prepared }
  | { at: "failed"; value: Prepared | null; message: string; pending: SignedTransfer | null };

/** Immutable context for a review, including when resuming a pending signature. */
export interface Review {
  rpc: DeviceRpc;
  broadcast: BroadcastPairClients | undefined;
  input: TransferInput;
  planned: PlannedTransfer;
  check: SimulationCheck;
  alsoApprove: boolean;
  network: string;
  walletName: string;
  metadata: readonly RecipientInfo[];
  routeMultisig: string;
}

export function CreateSheet(props: {
  onClose: () => void;
  onRefresh: () => void;
  current: boolean;
  receiptKey: string;
  review: Review;
  pending: SignedTransfer | null;
  onPendingChange: (pending: SignedTransfer | null) => void;
}) {
  const { onClose, review, receiptKey } = props;
  const { rpc, broadcast, input, planned, alsoApprove, routeMultisig, check, walletName } = review;
  const callbacks = useRef(props);
  callbacks.current = props;
  const wallet = useWallet();
  const signing = useReviewSigner();
  const { settings } = useSettings();
  const connection = useRef(settings);
  const latestSettings = useRef(settings);
  latestSettings.current = settings;
  const queries = useQueryClient();
  const adapter = useRef(wallet.wallet?.adapter);
  const latest = useRef(wallet);
  latest.current = wallet;
  const walletMatches = useCallback((statusOnly = false) => {
    const w = latest.current;
    const active = w.wallet?.adapter;
    // A saved signature can be checked by the returning account. It never
    // grants a replacement signing session to an already-open transfer.
    return (statusOnly || (callbacks.current.current && signing.current())) &&
      sameConnection(connection.current, latestSettings.current) &&
      active !== undefined && active === adapter.current &&
      active.name === walletName && active.connected && active.publicKey?.toBase58() === input.creator &&
      w.connected && !w.disconnecting && w.publicKey?.toBase58() === input.creator && (statusOnly || Boolean(w.signTransaction));
  }, [input.creator, walletName, signing]);
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const initialPending = useRef(props.pending);
  const consumed = useRef<Prepared | null>(null);
  const sendAbort = useRef<AbortController | null>(null);

  const settle = useCallback(
    async (entry: SignedTransfer, wire?: string) => {
      const resumeOnly = wire === undefined;
      const mine = ++run.current;
      sendAbort.current?.abort();
      const abort = new AbortController();
      sendAbort.current = abort;
      setPhase({ at: "sending", value: entry.value });
      try {
        const active = () => mine === run.current && !abort.signal.aborted && walletMatches(true);
        const outcome = await settleReceipt({
          key: receiptKey, receipt: transferReceipt(entry), settings: connection.current, current: active, resumeOnly,
          broadcast: () => broadcastPreparedTransfer({
            rpc, broadcast, signedB64: wire ?? "", signature: entry.signature,
            lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight, resumeOnly, signal: abort.signal,
          }),
        });
        if (!active() || outcome.state === "cancelled") return;
        if (outcome.state === "confirmed") {
          callbacks.current.onPendingChange(null);
          forgetSharedReads();
          void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] });
          showToast(WORDS.created(entry.value.intent.transactionIndex ?? ""));
          callbacks.current.onClose();
          navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${entry.value.intent.transactionIndex ?? ""}`);
          return;
        }
        if (outcome.state === "undecided") {
          setPhase({ at: "failed", value: entry.value, message: outcome.message, pending: entry });
          return;
        }
        // Proven not landed (notSent, on-chain failed, or expired on both endpoints) -> safe to rebuild.
        callbacks.current.onPendingChange(null);
        const message =
          outcome.state === "expired" ? BROADCAST_EXPIRED_MESSAGE
          : outcome.state === "notSent" && outcome.message !== "" ? outcome.message
          : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, message, pending: null });
      } catch (error) {
        if (run.current !== mine || abort.signal.aborted) return;
        if (!matchSubmission(readSubmission(receiptKey), transferReceipt(entry))) {
          callbacks.current.onPendingChange(null);
          callbacks.current.onClose();
          return;
        }
        const message = error instanceof SigningNetworkError || error instanceof ReceiptError
          ? error.message : "Check this signature again when connected.";
        setPhase({ at: "failed", value: entry.value, message, pending: entry });
      }
    },
    [rpc, broadcast, routeMultisig, queries, receiptKey, walletMatches],
  );

  const prepare = useCallback(async () => {
    const mine = ++run.current;
    setPhase({ at: "preparing" });
    try {
      const made = await prepareCreate(rpc, input, planned, alsoApprove);
      if (run.current !== mine) return;
      if (!made.ok) {
        setPhase({ at: "stopped", message: "stop" in made ? made.stop.message : made.refusal.message });
        return;
      }
      if (carriedTransfers(made.value.checked, input, planned) === null) {
        setPhase({ at: "stopped", message: "The proposal does not carry the transfer entered." });
        return;
      }
      setPhase({ at: "ready", value: made.value });
    } catch (error) {
      if (run.current !== mine) return;
      setPhase({ at: "stopped", message: isEndpointMismatch(error) ? ADDED.endpointsDisagree : error instanceof SendStop ? error.message : readErrorLine(error, "Couldn’t verify the proposal. Please try again.") });
    }
  }, [rpc, input, planned, alsoApprove]);

  // Invalidate an in-flight check or wallet response before a route change can broadcast it.
  useLayoutEffect(() => () => {
    run.current += 1;
    sendAbort.current?.abort();
  }, []);

  useEffect(() => {
    if (initialPending.current) void settle(initialPending.current);
    else void prepare();
  }, [prepare, settle]);

  const outOfDate = !walletMatches();
  useLayoutEffect(() => {
    if (outOfDate && phase.at !== "sending" && phase.at !== "stopped" && !(phase.at === "failed" && phase.pending)) {
      run.current += 1;
      setPhase({ at: "stopped", message: ADDED.changed });
    }
  }, [outOfDate, phase]);

  const sign = async (value: Prepared) => {
    if (consumed.current === value) return;
    consumed.current = value;
    const mine = ++run.current;
    setPhase({ at: "rechecking", value });
    try {
      if (!walletMatches()) throw new SendStop("planChanged", ADDED.changed);
      await recheckForWallet(rpc, input, planned, alsoApprove, check, value, broadcast);
      if (mine !== run.current) return;
      if (!walletMatches()) throw new SendStop("planChanged", ADDED.changed);
      if (readSubmission(receiptKey).kind !== "empty") {
        callbacks.current.onPendingChange(null);
        throw new SendStop("planChanged", RECEIPT_REQUIRED);
      }
    } catch (error) {
      if (mine !== run.current) return;
      const message = isEndpointMismatch(error) ? ADDED.endpointsDisagree
        : error instanceof SendStop ? error.message : readErrorLine(error, "Couldn’t recheck the transfer. Review it again.");
      setPhase({ at: "stopped", message });
      return;
    }
    setPhase({ at: "wallet", value });
    let entry: PendingSend<Prepared>;
    try {
      const request = signing.signTransaction;
      if (!request || !walletMatches()) throw new Error(ADDED.changed);
      const tx = bindTransactionGuard(toTransaction(value.prepared), () =>
        mine === run.current && walletMatches() && readSubmission(receiptKey).kind === "empty");
      const signed = await request(tx).catch((err) => {
        if (err instanceof SigningNetworkError) throw err;
        throw new Error(ADDED.walletClosed);
      });
      if (mine !== run.current) return;
      if (!walletMatches()) throw new Error(ADDED.changed);
      const verified = verifiedReply(value, input.creator, signed);
      if (!verified) throw new Error(ADDED.walletChanged);
      entry = verified;
    } catch (error) {
      if (mine !== run.current) return;
      const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
      setPhase({ at: "failed", value, message, pending: null });
      return;
    }
    // Wallet prompts may outlive an account, an approval, the recipient or the blockhash.
    const current = () => mine === run.current && walletMatches();
    setPhase({ at: "rechecking", value });
    try {
      // The wallet guard verified both providers before signing. Reconfirm their network on return.
      await verifySigningNetwork(connection.current);
      if (!current()) throw new SendStop("planChanged", ADDED.changed);
      await recheckForWallet(rpc, input, planned, alsoApprove, check, value, broadcast);
      if (!current()) throw new SendStop("planChanged", ADDED.changed);
      if (!await reserveSubmission(receiptKey, entry, current)) {
        if (current()) callbacks.current.onPendingChange(null);
        throw new SendStop("planChanged", RECEIPT_REQUIRED);
      }
      if (!current()) {
        clearReceipt(receiptKey, transferReceipt(entry));
        throw new SendStop("planChanged", ADDED.changed);
      }
    } catch (error) {
      if (mine !== run.current) return;
      const message = isEndpointMismatch(error) ? ADDED.endpointsDisagree
        : error instanceof SendStop ? error.message : readErrorLine(error, "Couldn’t recheck the transfer. Review it again.");
      setPhase({ at: "stopped", message });
      return;
    }
    const pending = { signature: entry.signature, value: entry.value };
    callbacks.current.onPendingChange(pending);
    await settle(pending, entry.signedB64);
  };

  const busy = phase.at === "wallet" || phase.at === "sending";
  const value = "value" in phase ? phase.value : null;
  const transfers = value ? carriedTransfers(value.checked, input, planned) : null;
  const first = transfers?.[0];
  const symbol = sendLabel(input.asset);
  const amount = shownAmount(sum(transfers?.map(t => t.amount) ?? []), symbol, input.asset.decimals);
  const many = planned.deliveries.length > 1;
  const title = !first ? "" : many ? `Send ${amount} to ${planned.deliveries.length} recipients` :
    describe({ ...first, asset: { ...input.asset, symbol }, to: input.recipient, amount: amount.split(NBSP)[0] ?? first.amount }).title;
  const index = value?.intent.transactionIndex;
  const holdLabel = alsoApprove ? ADDED.holdCreateApprove : ADDED.holdCreate;
  const rent = accountRent(planned, check);
  const purpose = alsoApprove ? WORDS.createApprove : WORDS.create;

  return (
    <Sheet open onClose={onClose} dismissible={!busy} label={purpose} title={purpose} meta={index ? `#${index}` : undefined} heading={title || undefined} testId="s07-sign">
      {phase.at === "preparing" ? <div className="s07-status" role="status" data-testid="s07-sign-preparing">{ADDED.preparing}</div> : null}
      {phase.at === "stopped" ? (
        <>
          <div className="os-block" role="alert" data-testid="s07-sign-stopped">{phase.message}</div>
          <button type="button" className="os-btn os-btn--secondary os-btn--wide s07-retry" onClick={props.onRefresh}>Return to transfer</button>
        </>
      ) : null}
      {value && transfers ? (
        <>
          <ol className="s07-payees" aria-label="Payments">
            {transfers.map((transfer, i) => {
              const delivery = planned.deliveries[i]!;
              const info = review.metadata[i]!;
              const cost = delivery.createsAccount ? accountRent(planned, check, transfer.to) : null;
              return <li className="s07-payee" key={delivery.recipient} data-testid="s07-review-recipient">
                <div className="s07-payee-title">
                  <bdi className="os-t-label">{info.label || (info.isNew ? WORDS.newRecipient : WORDS.recipient)}</bdi>
                  <strong className="os-t-label" data-numeric="">{shownAmount(transfer.amount, symbol, input.asset.decimals)}</strong>
                </div>
                <bdi className="os-t-mono-small" dir="ltr">{delivery.recipient}</bdi>
                {input.asset.mint !== "SOL" && <>
                  <span className="os-t-caption">{cost ? `New token account · ${cost}${NBSP}SOL rent` : "Token account"}</span>
                  <bdi className="os-t-mono-small" dir="ltr">{transfer.to}</bdi>
                </>}
              </li>;
            })}
          </ol>
          <dl className="s07-kv">
            {many && <><dt>Total</dt><dd data-testid="s07-review-total">{amount}</dd></>}
            <dt>From</dt>
            <dd>Vault {input.vaultIndex} · {review.network}
              <bdi className="os-t-mono-small s07-source-key" dir="ltr">{planned.vault}</bdi>
            </dd>
            {input.asset.mint !== "SOL" && <>
              <dt>Source account</dt><dd className="os-t-mono-small" data-testid="s07-review-source">{planned.source}</dd>
              {input.reviewedSource && input.balanceRaw && <>
                <dt>Associated balance</dt>
                <dd data-testid="s07-review-balance">{shownAmount(fromRaw(input.balanceRaw, input.asset.decimals), symbol, input.asset.decimals)}</dd>
              </>}
              <dt>Token</dt><dd data-testid="s07-review-identity">{assetIdentity(input.asset)}</dd>
              <dt>Token mint</dt><dd className="os-t-mono-small" data-testid="s07-review-mint">{input.asset.mint}</dd>
            </>}
            {input.memo.trim() ? <><dt>{WORDS.memo}</dt><dd><bdi className="s07-memotext">{input.memo.trim()}</bdi></dd></> : null}
            {rent ? <><dt>Token account rent paid by vault</dt><dd data-testid="s07-review-rent">{rent}{NBSP}SOL</dd></> : null}
            <dt>Wallet fee</dt>
            <dd data-testid="s07-review-fee">{networkFee(value.checked.computeBudget.priorityFeeLamports)}{NBSP}SOL</dd>
            <dt>Wallet deposit for proposal</dt>
            <dd data-testid="s07-review-deposit">≈{NBSP}{value.proposalRent}{NBSP}SOL</dd>
          </dl>
          <p className="s07-tags"><Tag id="simulatedAsVault" /></p>
          <p className="s07-next os-t-caption">{alsoApprove ? "This also casts your approval." : "This creates a proposal for members to approve."} {many ? "All payments execute together." : "Funds move only after execution."}</p>
        </>
      ) : null}
      {phase.at === "ready" && transfers && !outOfDate ? <HoldCreate label={holdLabel} accessible={`${holdLabel} · ${amount}${many ? " to " + transfers.length + " recipients" : ""}`} onConfirm={() => void sign(phase.value)} waitForSheet testId="s07-hold" /> : null}
      {phase.at === "rechecking" ? <div className="os-block" role="status" data-testid="s07-rechecking">Rechecking accounts and simulation…</div> : null}
      {phase.at === "wallet" ? <div className="os-block" role="status" data-testid="s07-sign-wallet">{ADDED.confirmInWallet(walletName)}</div> : null}
      {phase.at === "sending" ? <div className="os-block" role="status" data-testid="s07-sign-sending">{ADDED.sending}</div> : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block s07-failed" role="alert" data-testid="s07-sign-failed"><span>{phase.pending ? "Confirmation pending" : ADDED.notSent}</span><span className="os-t-caption">{phase.message}</span></div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide s07-retry" onClick={() => void (phase.pending ? settle(phase.pending) : prepare())} data-testid="s07-sign-retry">{phase.pending ? "Check status" : ADDED.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s07-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(input.creator))}</p> : null}
    </Sheet>
  );
}
