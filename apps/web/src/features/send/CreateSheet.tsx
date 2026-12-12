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
import { forgetSubmission, readSubmission, RECEIPT_REQUIRED, reserveSubmission } from "./pending.ts";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe } from "@opensquadron/decode";
import { Sheet, Tag, shortKey, NBSP } from "@opensquadron/ui-web";
import type { SimulationCheck } from "@opensquadron/contracts";
import { navigate, readErrorLine } from "../../app/index.ts";
import { BROADCAST_EXPIRED_MESSAGE } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import {
  accountRent, broadcastPreparedTransfer, carriedTransfer, isEndpointMismatch, prepareCreate, recheckForWallet, SendStop, toTransaction, verifiedReply,
} from "./engine.ts";
import type { DeviceRpc, PendingSend, PlannedTransfer, Prepared, TransferInput } from "./engine.ts";
import { assetIdentity, networkFee, PROPOSAL_RENT, sendLabel, shownAmount } from "./model.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { showToast } from "./toast.ts";
import { ADDED, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared }
  | { at: "stopped"; message: string }
  | { at: "rechecking"; value: Prepared }
  | { at: "wallet"; value: Prepared }
  | { at: "sending"; value: Prepared }
  | { at: "failed"; value: Prepared | null; message: string; pending: PendingSend | null };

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
  recipientName: string | null;
  newRecipient: boolean;
  routeMultisig: string;
}

export function CreateSheet(props: {
  onClose: () => void;
  onRefresh: () => void;
  current: boolean;
  receiptKey: string;
  review: Review;
  pending: PendingSend | null;
  onPendingChange: (pending: PendingSend | null) => void;
}) {
  const { onClose, review, receiptKey } = props;
  const { rpc, broadcast, input, planned, alsoApprove, routeMultisig, check, walletName } = review;
  const callbacks = useRef(props);
  callbacks.current = props;
  const wallet = useWallet();
  const queries = useQueryClient();
  const adapter = useRef(wallet.wallet?.adapter);
  const latest = useRef(wallet);
  latest.current = wallet;
  const walletMatches = useCallback(() => {
    const w = latest.current;
    const active = w.wallet?.adapter;
    return callbacks.current.current && active !== undefined && active === adapter.current &&
      active.name === walletName && active.connected && active.publicKey?.toBase58() === input.creator &&
      w.connected && !w.disconnecting && w.publicKey?.toBase58() === input.creator && Boolean(w.signTransaction);
  }, [input.creator, walletName]);
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const initialPending = useRef(props.pending);
  const consumed = useRef<Prepared | null>(null);
  const sendAbort = useRef<AbortController | null>(null);

  const settle = useCallback(
    async (entry: PendingSend, resumeOnly: boolean) => {
      const mine = ++run.current;
      sendAbort.current?.abort();
      const abort = new AbortController();
      sendAbort.current = abort;
      setPhase({ at: "sending", value: entry.value });
      try {
        const outcome = await broadcastPreparedTransfer({
          rpc,
          broadcast,
          signedB64: resumeOnly ? "" : entry.signedB64,
          signature: entry.signature,
          lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight,
          resumeOnly,
          signal: abort.signal,
        });
        if (run.current !== mine || abort.signal.aborted || outcome.state === "cancelled") return;
        if (outcome.state === "confirmed") {
          forgetSubmission(receiptKey, entry.signature);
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
        forgetSubmission(receiptKey, entry.signature);
        callbacks.current.onPendingChange(null);
        const message =
          outcome.state === "expired" ? BROADCAST_EXPIRED_MESSAGE
          : outcome.state === "notSent" && outcome.message !== "" ? outcome.message
          : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, message, pending: null });
      } catch {
        if (run.current !== mine || abort.signal.aborted) return;
        setPhase({ at: "failed", value: entry.value, message: "Check this signature again when connected.", pending: entry });
      }
    },
    [rpc, broadcast, routeMultisig, queries, receiptKey],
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
      if (carriedTransfer(made.value.checked, input, planned) === null) {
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
    if (initialPending.current) void settle(initialPending.current, true);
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
    let entry: PendingSend;
    try {
      const request = latest.current.signTransaction;
      if (!request || !walletMatches()) throw new Error(ADDED.changed);
      const signed = await request(toTransaction(value.prepared)).catch(() => { throw new Error(ADDED.walletClosed); });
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
      await recheckForWallet(rpc, input, planned, alsoApprove, check, value, broadcast);
      if (!current()) throw new SendStop("planChanged", ADDED.changed);
      if (!await reserveSubmission(receiptKey, entry, current)) {
        if (current()) callbacks.current.onPendingChange(null);
        throw new SendStop("planChanged", RECEIPT_REQUIRED);
      }
      if (!current()) {
        forgetSubmission(receiptKey, entry.signature);
        throw new SendStop("planChanged", ADDED.changed);
      }
    } catch (error) {
      if (mine !== run.current) return;
      const message = isEndpointMismatch(error) ? ADDED.endpointsDisagree
        : error instanceof SendStop ? error.message : readErrorLine(error, "Couldn’t recheck the transfer. Review it again.");
      setPhase({ at: "stopped", message });
      return;
    }
    callbacks.current.onPendingChange(entry);
    await settle(entry, false);
  };

  const busy = phase.at === "wallet" || phase.at === "sending";
  const value = "value" in phase ? phase.value : null;
  const transfer = value ? carriedTransfer(value.checked, input, planned) : null;
  const symbol = sendLabel(input.asset);
  const amount = shownAmount(input.amount, symbol, input.asset.decimals);
  const title = transfer ? describe({ ...transfer, asset: { ...input.asset, symbol }, to: input.recipient, amount: amount.split(NBSP)[0] ?? transfer.amount }).title : "";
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
      {value && transfer ? (
        <>
          <div className="s07-payee" data-testid="s07-review-recipient">
            <span className="os-t-caption">{review.recipientName || (review.newRecipient ? WORDS.newRecipient : WORDS.recipient)}</span>
            <bdi className="os-t-mono-small" dir="ltr">{input.recipient}</bdi>
          </div>
          <dl className="s07-kv">
            <dt>From</dt>
            <dd>Vault {input.vaultIndex} · {review.network}</dd>
            {input.asset.mint !== "SOL" && <>
              <dt>Token</dt><dd data-testid="s07-review-identity">{assetIdentity(input.asset)}</dd>
              <dt>Token mint</dt><dd className="os-t-mono-small" data-testid="s07-review-mint">{input.asset.mint}</dd>
            </>}
            {input.memo.trim() ? <><dt>{WORDS.memo}</dt><dd><bdi className="s07-memotext">{input.memo.trim()}</bdi></dd></> : null}
            {rent ? <><dt>Vault pays for new token account</dt><dd>{rent}{NBSP}SOL</dd></> : null}
            <dt>Wallet fee</dt>
            <dd data-testid="s07-review-fee">{networkFee(value.checked.computeBudget.priorityFeeLamports)}{NBSP}SOL</dd>
            <dt>Proposal rent</dt>
            <dd>≈{NBSP}{PROPOSAL_RENT}{NBSP}SOL</dd>
          </dl>
          <p className="s07-tags"><Tag id="simulatedAsVault" /></p>
          <p className="s07-next os-t-caption">{alsoApprove ? "This also casts your approval." : "This creates a proposal for members to approve."} Funds move only after execution.</p>
        </>
      ) : null}
      {phase.at === "ready" && transfer && !outOfDate ? <HoldCreate label={holdLabel} accessible={`${holdLabel} · ${amount}`} onConfirm={() => void sign(phase.value)} waitForSheet testId="s07-hold" /> : null}
      {phase.at === "rechecking" ? <div className="os-block" role="status" data-testid="s07-rechecking">Rechecking accounts and simulation…</div> : null}
      {phase.at === "wallet" ? <div className="os-block" role="status" data-testid="s07-sign-wallet">{ADDED.confirmInWallet(walletName)}</div> : null}
      {phase.at === "sending" ? <div className="os-block" role="status" data-testid="s07-sign-sending">{ADDED.sending}</div> : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block s07-failed" role="alert" data-testid="s07-sign-failed"><span>{phase.pending ? "Confirmation pending" : ADDED.notSent}</span><span className="os-t-caption">{phase.message}</span></div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide s07-retry" onClick={() => void (phase.pending ? settle(phase.pending, true) : prepare())} data-testid="s07-sign-retry">{phase.pending ? "Check status" : ADDED.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s07-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(input.creator))}</p> : null}
    </Sheet>
  );
}
