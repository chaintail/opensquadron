/**
 * The signing step for a create proposal, until S11 (WEB-07) takes the create purpose over.
 *
 * Order, which is the signing rule of PLAN section 3.3: the proposal transaction is built on this
 * device, `verifyPrepared` checks it against what the form showed, the bytes are decoded again and
 * must be the entered transfer, and only then does the hold unlock. The wallet is asked after the
 * hold, for exactly those bytes; what it returns must carry the same message.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe } from "@opensquadron/decode";
import { Sheet, Tag, shortKey, NBSP } from "@opensquadron/ui-web";
import { assetLabel, navigate, readErrorLine } from "../../app/index.ts";
import { BROADCAST_EXPIRED_MESSAGE, extractSignature } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import {
  broadcastPreparedTransfer, carriedTransfer, isEndpointMismatch, prepareCreate, sameMessage, SendStop, toBase64, toTransaction,
} from "./engine.ts";
import type { DeviceRpc, PendingSend, PlannedTransfer, Prepared, TransferInput } from "./engine.ts";
import { shownAmount } from "./model.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { showToast } from "./toast.ts";
import { ADDED, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared }
  | { at: "sending"; value: Prepared }
  | { at: "failed"; value: Prepared | null; message: string; pending: PendingSend | null };

export function CreateSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  broadcast?: BroadcastPairClients;
  pending?: PendingSend | null;
  onPendingChange?: (pending: PendingSend | null) => void;
  input: TransferInput;
  planned: PlannedTransfer;
  alsoApprove: boolean;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, alsoApprove, routeMultisig } = props;
  const callbacks = useRef({ onClose, onPendingChange: props.onPendingChange });
  callbacks.current = { onClose, onPendingChange: props.onPendingChange };
  // What was shown when the person chose to create is what is built and checked; the form behind
  // may re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ rpc: props.rpc, broadcast: props.broadcast, input: props.input, planned: props.planned }));
  const { rpc, broadcast, input, planned } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const initialPending = useRef(props.pending ?? null);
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
          signedB64: entry.signedB64,
          signature: entry.signature,
          lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight,
          resumeOnly,
          signal: abort.signal,
        });
        if (run.current !== mine || abort.signal.aborted || outcome.state === "cancelled") return;
        if (outcome.state === "confirmed") {
          callbacks.current.onPendingChange?.(null);
          showToast(WORDS.created(entry.value.intent.transactionIndex ?? ""));
          callbacks.current.onClose();
          navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${entry.value.intent.transactionIndex ?? ""}`);
          return;
        }
        if (outcome.state === "undecided") {
          const updated: PendingSend = { ...entry, signature: outcome.signature || entry.signature };
          callbacks.current.onPendingChange?.(updated);
          setPhase({ at: "failed", value: entry.value, message: outcome.message, pending: updated });
          return;
        }
        // Proven not landed (notSent, on-chain failed, or expired on both endpoints) -> safe to rebuild.
        callbacks.current.onPendingChange?.(null);
        const message =
          outcome.state === "expired" ? BROADCAST_EXPIRED_MESSAGE
          : outcome.state === "notSent" && outcome.message !== "" ? outcome.message
          : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, message, pending: null });
      } catch (error) {
        if (run.current !== mine || abort.signal.aborted) return;
        const keep = entry.signature !== "" ? entry : null;
        callbacks.current.onPendingChange?.(keep);
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, message, pending: keep });
      }
    },
    [rpc, broadcast, routeMultisig],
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
      setPhase({ at: "stopped", message: isEndpointMismatch(error) ? ADDED.endpointsDisagree : error instanceof SendStop ? error.message : readErrorLine(error, ADDED.loadFailed) });
    }
  }, [rpc, input, planned, alsoApprove]);

  useEffect(() => {
    if (open) {
      const existing = initialPending.current;
      initialPending.current = null;
      if (existing) void settle(existing, true);
      else void prepare();
    } else {
      run.current += 1;
      sendAbort.current?.abort();
    }
    return () => {
      sendAbort.current?.abort();
    };
  }, [open, prepare, settle]);

  const sign = useCallback(
    async (value: Prepared) => {
      setPhase({ at: "wallet", value });
      try {
        let signed;
        try {
          if (!wallet.signTransaction) throw new Error("no signer");
          signed = await wallet.signTransaction(toTransaction(value.prepared));
        } catch {
          throw new Error(ADDED.walletClosed);
        }
        if (!sameMessage(value.prepared, signed)) throw new Error(ADDED.walletChanged);
        const signedB64 = toBase64(signed);
        const sig = extractSignature(signedB64);
        if (sig === null && broadcast !== undefined) throw new Error(ADDED.walletChanged);
        const entry: PendingSend = { value, signedB64, signature: sig ?? "" };
        callbacks.current.onPendingChange?.(entry);
        await settle(entry, false);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value, message, pending: null });
      }
    },
    [wallet, broadcast, settle],
  );

  const busy = phase.at === "wallet" || phase.at === "sending";
  const walletName = wallet.wallet?.adapter.name ?? "";
  const key = wallet.publicKey?.toBase58() ?? input.creator;
  const value = phase.at === "ready" || phase.at === "wallet" || phase.at === "sending" || phase.at === "failed" ? phase.value : null;
  const transfer = value ? carriedTransfer(value.checked, input, planned) : null;
  const asset = input.asset;
  const symbol = assetLabel(asset);
  // `carriedTransfer` derived the destination from `input.recipient` (the address itself for SOL, its
  // associated token account for a token), so the recipient shown is the one the bytes pay.
  const title = transfer ? describe({ ...transfer, asset, to: input.recipient, amount: shownAmount(transfer.amount, symbol, asset.decimals).split(NBSP)[0] ?? transfer.amount }).title : "";
  const index = value?.intent.transactionIndex ?? null;
  const holdLabel = alsoApprove ? ADDED.holdCreateApprove : ADDED.holdCreate;

  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={alsoApprove ? WORDS.createApprove : WORDS.create} title={alsoApprove ? WORDS.createApprove : WORDS.create} meta={index ? `#${index}` : undefined} heading={title || undefined} testId="s07-sign">
      {phase.at === "preparing" ? <div className="s07-status" role="status" data-testid="s07-sign-preparing">{ADDED.preparing}</div> : null}
      {phase.at === "stopped" ? (
        <div className="os-block" role="alert" data-testid="s07-sign-stopped">{phase.message}</div>
      ) : null}
      {value ? (
        <>
          <dl className="s07-kv">
            <dt>{ADDED.summaryAmount}</dt>
            <dd data-numeric="">{shownAmount(input.amount, symbol, asset.decimals)}</dd>
            <dt>{ADDED.summaryFrom}</dt>
            <dd>{WORDS.vault0}</dd>
          </dl>
          <p className="s07-tags"><Tag id="simulatedAsVault" /></p>
        </>
      ) : null}
      {phase.at === "ready" ? <HoldCreate label={holdLabel} accessible={`${holdLabel} ${symbol}`.trim()} onConfirm={() => void sign(phase.value)} waitForSheet testId="s07-hold" /> : null}
      {phase.at === "wallet" ? <div className="os-block" role="status" data-testid="s07-sign-wallet">{ADDED.confirmInWallet(walletName)}</div> : null}
      {phase.at === "sending" ? <div className="os-block" role="status" data-testid="s07-sign-sending">{ADDED.sending}</div> : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block s07-failed" role="alert" data-testid="s07-sign-failed"><span>{ADDED.notSent}</span><span className="os-t-caption">{phase.message}</span></div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide s07-retry" onClick={() => void (phase.pending ? settle(phase.pending, true) : prepare())} data-testid="s07-sign-retry">{ADDED.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s07-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
