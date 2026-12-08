/**
 * The signing step for an imported proposal, in the order of PLAN section 3.3: the proposal
 * transaction is built on this device, `verifyPrepared` checks it against the intent made from what
 * the screen showed, the bytes are decoded again and must carry the very message that was decoded
 * on screen, and only then does the hold unlock. The wallet is asked after the hold, for exactly
 * those bytes; what it returns must carry the same message.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe } from "@opensquadron/decode";
import { Sheet, Tag, shortKey } from "@opensquadron/ui-web";
import { navigate, readErrorLine } from "../../app/index.ts";
import { BROADCAST_EXPIRED_MESSAGE, extractSignature } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { sameMessage, toBase64, toTransaction } from "../send/engine.ts";
import type { DeviceRpc, Prepared } from "../send/engine.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { broadcastPreparedImport, carriedActions, EndpointMismatchError, ImportStop, prepareImport } from "./plan.ts";
import type { ImportInput, PendingImport, PlannedImport } from "./plan.ts";
import { showToast } from "./toast.ts";
import { STATES, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared; titles: string[] }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared; titles: string[] }
  | { at: "sending"; value: Prepared; titles: string[] }
  | { at: "failed"; value: Prepared; titles: string[]; message: string; pending: PendingImport | null };

export function ImportSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  broadcast?: BroadcastPairClients;
  pending?: PendingImport | null;
  onPendingChange?: (pending: PendingImport | null) => void;
  input: ImportInput;
  planned: PlannedImport;
  alsoApprove: boolean;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, alsoApprove, routeMultisig } = props;
  const callbacks = useRef({ onClose, onPendingChange: props.onPendingChange });
  callbacks.current = { onClose, onPendingChange: props.onPendingChange };
  // What was shown when the person chose to create is what is built and checked; the screen behind
  // may re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ rpc: props.rpc, broadcast: props.broadcast, input: props.input, planned: props.planned }));
  const { rpc, broadcast, input, planned } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const initialPending = useRef(props.pending ?? null);
  const sendAbort = useRef<AbortController | null>(null);

  const settle = useCallback(
    async (entry: PendingImport, resumeOnly: boolean) => {
      const mine = ++run.current;
      sendAbort.current?.abort();
      const abort = new AbortController();
      sendAbort.current = abort;
      setPhase({ at: "sending", value: entry.value, titles: entry.titles });
      try {
        const outcome = await broadcastPreparedImport({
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
          const updated: PendingImport = { ...entry, signature: outcome.signature || entry.signature };
          callbacks.current.onPendingChange?.(updated);
          setPhase({ at: "failed", value: entry.value, titles: entry.titles, message: outcome.message, pending: updated });
          return;
        }
        // Proven not landed (notSent, on-chain failed, or expired on both endpoints) -> safe to rebuild.
        callbacks.current.onPendingChange?.(null);
        const message =
          outcome.state === "expired" ? BROADCAST_EXPIRED_MESSAGE
          : outcome.state === "notSent" && outcome.message !== "" ? outcome.message
          : STATES.notSent;
        setPhase({ at: "failed", value: entry.value, titles: entry.titles, message, pending: null });
      } catch (error) {
        if (run.current !== mine || abort.signal.aborted) return;
        const keep = entry.signature !== "" ? entry : null;
        callbacks.current.onPendingChange?.(keep);
        const message = error instanceof Error && error.message !== "" ? error.message : STATES.notSent;
        setPhase({ at: "failed", value: entry.value, titles: entry.titles, message, pending: keep });
      }
    },
    [rpc, broadcast, routeMultisig],
  );

  const prepare = useCallback(async () => {
    const mine = ++run.current;
    setPhase({ at: "preparing" });
    try {
      const made = await prepareImport(rpc, input, planned, alsoApprove);
      if (run.current !== mine) return;
      if (!made.ok) {
        setPhase({ at: "stopped", message: "stop" in made ? made.stop.message : made.refusal.message });
        return;
      }
      const carried = carriedActions(made.value, planned);
      if (carried === null) {
        setPhase({ at: "stopped", message: STATES.notCarried });
        return;
      }
      setPhase({ at: "ready", value: made.value, titles: carried.actions.map((a) => describe(a).title) });
    } catch (error) {
      if (run.current !== mine) return;
      setPhase({ at: "stopped", message: error instanceof EndpointMismatchError ? STATES.endpointsDisagree : error instanceof ImportStop ? error.message : readErrorLine(error, STATES.loadFailed) });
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
    async (value: Prepared, titles: string[]) => {
      setPhase({ at: "wallet", value, titles });
      try {
        let signed;
        try {
          if (!wallet.signTransaction) throw new Error("no signer");
          signed = await wallet.signTransaction(toTransaction(value.prepared));
        } catch {
          throw new Error(STATES.walletClosed);
        }
        if (!sameMessage(value.prepared, signed)) throw new Error(STATES.walletChanged);
        const signedB64 = toBase64(signed);
        const sig = extractSignature(signedB64);
        if (sig === null && broadcast !== undefined) throw new Error(STATES.walletChanged);
        const entry: PendingImport = { value, titles, signedB64, signature: sig ?? "" };
        callbacks.current.onPendingChange?.(entry);
        await settle(entry, false);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : STATES.notSent;
        setPhase({ at: "failed", value, titles, message, pending: null });
      }
    },
    [wallet, broadcast, settle],
  );

  const busy = phase.at === "wallet" || phase.at === "sending";
  const walletName = wallet.wallet?.adapter.name ?? "";
  const key = wallet.publicKey?.toBase58() ?? input.creator;
  const value = phase.at === "stopped" || phase.at === "preparing" ? null : phase.value;
  const titles = phase.at === "stopped" || phase.at === "preparing" ? [] : phase.titles;
  const index = value?.intent.transactionIndex ?? null;
  const holdLabel = alsoApprove ? STATES.holdCreateApprove : STATES.holdCreate;
  const heading = titles.length === 1 ? titles[0] : titles.length > 1 ? `${titles.length} actions` : undefined;
  const name = alsoApprove ? WORDS.createApprove : WORDS.create;

  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={name} title={name} meta={index ? `#${index}` : undefined} heading={heading} testId="s14-sign">
      {phase.at === "preparing" ? <div className="im-status" role="status" data-testid="s14-sign-preparing">{STATES.preparing}</div> : null}
      {phase.at === "stopped" ? <div className="os-block" role="alert" data-testid="s14-sign-stopped">{phase.message}</div> : null}
      {value ? (
        <>
          {titles.length > 1 ? (
            <ul className="im-titles os-t-body" data-testid="s14-sign-titles">
              {titles.map((t, i) => <li key={`${t}-${i}`}>{t}</li>)}
            </ul>
          ) : null}
          <p className="im-tags"><Tag id="simulatedAsVault" /></p>
        </>
      ) : null}
      {phase.at === "ready" ? <HoldCreate label={holdLabel} accessible={holdLabel} onConfirm={() => void sign(phase.value, phase.titles)} waitForSheet testId="s14-hold" /> : null}
      {phase.at === "wallet" ? <div className="os-block" role="status" data-testid="s14-sign-wallet">{STATES.confirmInWallet(walletName)}</div> : null}
      {phase.at === "sending" ? <div className="os-block" role="status" data-testid="s14-sign-sending">{STATES.sending}</div> : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block im-failed" role="alert" data-testid="s14-sign-failed"><span>{STATES.notSent}</span><span className="os-t-caption">{phase.message}</span></div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide im-retry" onClick={() => void (phase.pending ? settle(phase.pending, true) : prepare())} data-testid="s14-sign-retry">{STATES.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="im-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
