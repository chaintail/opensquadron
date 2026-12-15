/**
 * The signing step for a config proposal. Order, which is the signing rule of PLAN section 3.3: the
 * squadron is read again from two endpoints, the proposal transaction is built on this device,
 * `verifyPrepared` checks it against what the screen showed, the actions are decoded again from the
 * checked bytes and must be those shown, and only then does the hold unlock. The wallet is asked
 * after the hold, for exactly those bytes; what it returns must carry the same message.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWallet } from "@solana/wallet-adapter-react";
import { forgetSharedReads } from "@opensquadron/solana";
import { describe, describeConfigActions } from "@opensquadron/decode";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { Sheet, shortKey } from "@opensquadron/ui-web";
import { navigate, readErrorLine, useSettings } from "../../app/index.ts";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { BROADCAST_EXPIRED_MESSAGE, bytesToBase64 } from "../../data/live/broadcast.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { verifySignedTransaction } from "../sign/intent.ts";
import { sameConnection, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { readSubmission, type Submission } from "../send/receipt.ts";
import { clearReceipt, matchSubmission, ReceiptError, reserveReceipt, settleReceipt } from "../send/settlement.ts";
import { broadcastPreparedConfig, ChangeStop, EndpointMismatchError, prepareCreate, recheckCreate, sameControlState, sameMessage, toTransaction } from "./engine.ts";
import type { CreateInput, Device, Known, PendingConfig, Prepared } from "./engine.ts";
import { amountText } from "../members/model.ts";
import { ActionKeys } from "./ActionKeys.tsx";
import { ruleOf, ruleSummary } from "./impact.ts";
import { shorten } from "./model.ts";
import { showToast } from "./toast.ts";
import { C } from "./words.ts";

import { configReceiptKey } from "./ReceiptStatus.tsx";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared }
  | { at: "stopped"; message: string }
  | { at: "checking"; value: Prepared }
  | { at: "wallet"; value: Prepared }
  | { at: "sending"; value: Prepared }
  | { at: "failed"; value: Prepared | null; message: string; pending: PendingConfig | null };

export function CreateSheet(props: {
  open: boolean;
  blocked?: boolean;
  onClose: () => void;
  device: Device;
  known: Known;
  input: CreateInput;
  pending?: PendingConfig | null;
  onPendingChange: (pending: PendingConfig | null) => void;
  /** The squadron as it was shown: the "before" of the actions the sheet decodes again. */
  snapshot: SquadronSnapshot;
  nameOf: (key: Address) => string;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, nameOf } = props;
  const { settings } = useSettings();
  const queries = useQueryClient();
  const originalSettings = useRef(settings);
  const callbacks = useRef({ onClose, onPendingChange: props.onPendingChange });
  callbacks.current = { onClose, onPendingChange: props.onPendingChange };
  // What was shown when the person chose to create is what is built and checked; the form behind may
  // re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ device: props.device, known: props.known, input: props.input, snapshot: props.snapshot, routeMultisig: props.routeMultisig }));
  const { device, known, input, snapshot, routeMultisig } = frozen;
  const receiptKey = configReceiptKey(originalSettings.current.network, routeMultisig, input.creator);
  const initialPending = useRef(props.pending);
  const wallet = useWallet();
  const signing = useReviewSigner();
  const live = useRef({ props, wallet, settings });
  live.current = { props, wallet, settings };
  const initialAdapter = useRef(wallet.wallet?.adapter);
  // Status for a saved signature belongs to the account. A new signature also requires
  // the uninterrupted session in which this particular sheet was opened.
  const sameAccount = useCallback(() => {
    const { props: p, wallet: w, settings: latest } = live.current;
    return p.open && p.device === device && p.routeMultisig === routeMultisig && p.input.creator === input.creator &&
      sameConnection(originalSettings.current, latest) && !w.disconnecting && w.connected &&
      w.wallet?.adapter === initialAdapter.current && w.wallet?.adapter.connected === true &&
      w.publicKey?.toBase58() === input.creator && w.wallet.adapter.publicKey?.toBase58() === input.creator;
  }, [device, routeMultisig, input.creator]);
  const currentContext = useCallback(() => {
    const { props: p } = live.current;
    return signing.current() && sameAccount() && !p.blocked &&
      JSON.stringify(p.input) === JSON.stringify(input) && JSON.stringify(p.known) === JSON.stringify(known) &&
      sameControlState(p.snapshot, snapshot);
  }, [signing, sameAccount, input, known, snapshot]);
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const consumed = useRef<Prepared | null>(null);
  const sendAbort = useRef<AbortController | null>(null);

  const settle = useCallback(
    async (entry: PendingConfig, wire?: string) => {
      const resumeOnly = wire === undefined;
      const mine = ++run.current;
      sendAbort.current?.abort();
      const abort = new AbortController();
      sendAbort.current = abort;
      setPhase({ at: "sending", value: entry.value });
      try {
        const current = () => run.current === mine && !abort.signal.aborted && sameAccount();
        const outcome = await settleReceipt({
          key: receiptKey, receipt: entry.receipt, settings: originalSettings.current, current, resumeOnly,
          broadcast: () => broadcastPreparedConfig({
            device, signedB64: wire ?? "", signature: entry.receipt.signature,
            lastValidBlockHeight: entry.receipt.lastValidBlockHeight, resumeOnly, signal: abort.signal,
          }),
        });
        if (!current() || outcome.state === "cancelled") return;
        if (outcome.state === "confirmed") {
          callbacks.current.onPendingChange(null);
          forgetSharedReads();
          void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] });
          const index = entry.value.intent.transactionIndex ?? "";
          showToast(C.created(index));
          callbacks.current.onClose();
          navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${index}`);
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
          : C.notSent;
        setPhase({ at: "failed", value: entry.value, message, pending: null });
      } catch (error) {
        if (run.current !== mine || abort.signal.aborted) return;
        if (!matchSubmission(readSubmission(receiptKey), entry.receipt)) {
          callbacks.current.onPendingChange(null);
          callbacks.current.onClose();
          return;
        }
        const message = error instanceof SigningNetworkError || error instanceof ReceiptError
          ? error.message : "Couldn’t confirm this proposal. Check status again when connected.";
        setPhase({ at: "failed", value: entry.value, message, pending: entry });
      }
    },
    [device, queries, routeMultisig, sameAccount, receiptKey],
  );

  const prepare = useCallback(async () => {
    const mine = ++run.current;
    setPhase({ at: "preparing" });
    try {
      const made = await prepareCreate(device, known, input, snapshot);
      if (run.current !== mine) return;
      if (!made.ok) {
        setPhase({ at: "stopped", message: "stop" in made ? made.stop.message : made.refusal.message });
        return;
      }
      setPhase({ at: "ready", value: made.value });
    } catch (error) {
      if (run.current !== mine) return;
      setPhase({ at: "stopped", message: error instanceof EndpointMismatchError ? C.endpointsDisagree : error instanceof ChangeStop ? error.message : readErrorLine(error, C.loadFailed) });
    }
  }, [device, known, input, snapshot]);

  useLayoutEffect(() => () => {
    run.current += 1;
    sendAbort.current?.abort();
  }, []);

  useEffect(() => {
    if (open) {
      const pending = initialPending.current;
      const state = readSubmission(receiptKey);
      if (pending && pending.receiptKey === receiptKey && matchSubmission(state, pending.receipt)) {
        void settle(pending);
      } else if (state.kind !== "empty" || pending) {
        callbacks.current.onPendingChange(null);
        setPhase({ at: "stopped", message: state.kind === "pending"
          ? "A settings change is pending. Open Propose change in Members to check its status."
          : state.kind === "empty" ? "This receipt changed. Review the current proposals before trying again."
          : "Check site storage and your proposals before trying again." });
      } else void prepare();
    } else {
      run.current += 1;
      sendAbort.current?.abort();
    }
    return () => {
      run.current += 1;
      sendAbort.current?.abort();
    };
  }, [open, prepare, receiptKey, settle]);

  const sign = useCallback(
    async (value: Prepared) => {
      if (consumed.current === value) return;
      consumed.current = value;
      const mine = ++run.current;
      setPhase({ at: "checking", value });
      try {
        if (!currentContext()) throw new ChangeStop("changed", C.changedSinceShown);
        await recheckCreate(device, known, input, value);
        if (run.current !== mine) return;
        if (!currentContext()) throw new ChangeStop("changed", C.changedSinceShown);
        if (readSubmission(receiptKey).kind !== "empty") {
          callbacks.current.onPendingChange(null);
          callbacks.current.onClose();
          return;
        }
        setPhase({ at: "wallet", value });
        let signed;
        try {
          if (!signing.signTransaction) throw new Error("no signer");
          const tx = bindTransactionGuard(toTransaction(value.prepared), () =>
            run.current === mine && currentContext() && readSubmission(receiptKey).kind === "empty");
          signed = await signing.signTransaction(tx);
        } catch (err) {
          if (err instanceof SigningNetworkError) throw err;
          throw new Error(C.walletClosed);
        }
        if (run.current !== mine) return;
        if (!currentContext()) throw new ChangeStop("changed", C.changedSinceShown);
        // Preserve the independent message check. Verify the exact serialized bytes forwarded below.
        if (!sameMessage(value.prepared, signed) || value.prepared.feePayer !== input.creator) throw new Error(C.walletChanged);
        const wire = Uint8Array.from(signed.serialize());
        const verified = verifySignedTransaction(value.checked.bytes, wire, input.creator);
        if (!verified.ok) throw new Error(C.walletChanged);
        await recheckCreate(device, known, input, value);
        const current = () => run.current === mine && currentContext();
        if (!current()) throw new ChangeStop("changed", C.changedSinceShown);
        await verifySigningNetwork(originalSettings.current);
        if (!current()) throw new ChangeStop("changed", C.changedSinceShown);
        const receipt: Submission = { index: value.intent.transactionIndex!, signature: verified.signature,
          lastValidBlockHeight: value.prepared.lastValidBlockHeight };
        if (!await reserveReceipt(receiptKey, receipt, current)) {
          if (current()) callbacks.current.onPendingChange(null);
          throw new ReceiptError("Couldn’t save the receipt. Check site storage and any pending change before retrying.");
        }
        if (!current()) {
          clearReceipt(receiptKey, receipt);
          throw new ChangeStop("changed", C.changedSinceShown);
        }
        const entry = { value, receipt, receiptKey };
        callbacks.current.onPendingChange(entry);
        await settle(entry, bytesToBase64(wire));
      } catch (error) {
        if (run.current !== mine) return;
        const message = error instanceof EndpointMismatchError ? C.endpointsDisagree
          : error instanceof ChangeStop || error instanceof ReceiptError || error instanceof SigningNetworkError || (error instanceof Error && [C.walletClosed, C.walletChanged].some((word) => word === error.message)) ? error.message
          : readErrorLine(error, C.loadFailed);
        setPhase({ at: "failed", value, message, pending: null });
      }
    },
    [signing, device, known, input, currentContext, settle, receiptKey],
  );

  const statusOnly = phase.at === "sending" || (phase.at === "failed" && phase.pending !== null) ||
    (phase.at === "preparing" && !!initialPending.current);
  const ended = !statusOnly && phase.at !== "stopped" && !signing.current();
  const returnButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (ended) {
      run.current += 1;
      returnButton.current?.focus();
    }
  }, [ended]);

  const busy = phase.at === "checking" || phase.at === "wallet" || phase.at === "sending";
  const walletName = wallet.wallet?.adapter.name ?? "";
  const key = wallet.publicKey?.toBase58() ?? input.creator;
  const value = phase.at === "checking" || phase.at === "ready" || phase.at === "wallet" || phase.at === "sending" || phase.at === "failed" ? phase.value : null;
  // What the checked bytes carry, worded by the same table as the screen.
  const rule = value && ruleOf(value.carried);
  const carried = value ? describeConfigActions(value.carried, value.state) : [];
  const index = value?.intent.transactionIndex ?? null;
  const holdLabel = input.alsoApprove ? C.holdCreateApprove : C.holdCreate;
  const title = input.alsoApprove ? C.createApprove : C.create;
  const heading = carried.length === 0 ? undefined : carried.length === 1 ? describe(carried[0]!).title : `${carried.length} changes`;

  if (ended) return (
    <Sheet open={open} onClose={onClose} label={title} title={title} testId="wc-sign">
      <div className="os-block" role="alert" data-testid="wc-sign-ended">{C.sessionEnded}</div>
      <button type="button" ref={returnButton} className="os-btn os-btn--primary os-btn--wide wc-retry" onClick={onClose}>
        {C.returnToChanges}
      </button>
    </Sheet>
  );
  return (
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={title} title={title} meta={index ? `#${index}` : undefined} heading={heading} testId="wc-sign">
      {phase.at === "preparing" ? (
        <div className="wc-status" role="status" data-testid="wc-sign-preparing">
          {C.preparing}
        </div>
      ) : null}
      {phase.at === "stopped" ? (
        <div className="os-block" role="alert" data-testid="wc-sign-stopped">
          {phase.message}
        </div>
      ) : null}
      {value ? (
        <ol className="wc-actions wc-actions--sheet" data-testid="wc-sign-actions">
          {carried.map((a, n) => (
            <li key={n} className="wc-action" data-testid={`wc-sign-action-${n}`}>
              <dl className="wc-lines">
                <dt className="os-t-caption">{C.before}</dt>
                <dd className="os-t-body">{shorten(a.before, nameOf)}</dd>
                <dt className="os-t-caption">{C.after}</dt>
                <dd className="os-t-body">{shorten(a.after, nameOf)}</dd>
              </dl>
              <ActionKeys action={value.carried[n]!} snapshot={value.state} precision={input.precision} />
            </li>
          ))}
        </ol>
      ) : null}
      {value ? (
        <div className="wc-summary os-t-body-small" data-testid="wc-cost">
          {rule ? <p data-testid="wc-sign-rule">{ruleSummary(rule, value.state)}</p> : null}
          <p>Two endpoints simulated the proposal.</p>
          <p>Wallet cost including fees and rent <strong>{amountText("SOL", value.debitLamports)}</strong></p>
          <p className="os-t-caption">Includes {value.checked.computeBudget.priorityFeeLamports} lamports in priority fees. Execution costs are separate.</p>
          <p className="os-t-caption">Signing wallet</p>
          <p className="wc-key-full os-t-mono-small">{input.creator}</p>
        </div>
      ) : null}
      {phase.at === "checking" ? <p role="status">Checking account details and cost again…</p> : null}
      {phase.at === "ready" && !currentContext() ? <p role="alert">{C.changedSinceShown}</p> : null}
      {phase.at === "ready" && currentContext() ? <HoldCreate label={holdLabel} accessible={holdLabel} onConfirm={() => void sign(phase.value)} testId="wc-hold" /> : null}
      {phase.at === "wallet" ? (
        <div className="os-block" role="status" data-testid="wc-sign-wallet">
          {C.confirmInWallet(walletName)}
        </div>
      ) : null}
      {phase.at === "sending" ? (
        <div className="os-block" role="status" data-testid="wc-sign-sending">
          {C.sending}
        </div>
      ) : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block wc-failed" role="alert" data-testid="wc-sign-failed">
            <span>{phase.pending ? "Waiting for confirmation" : C.notSent}</span>
            <span className="os-t-caption">{phase.message}</span>
          </div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide wc-retry" onClick={() => void (phase.pending ? settle(phase.pending) : prepare())} data-testid="wc-sign-retry">
            {phase.pending ? "Check status" : C.tryAgain}
          </button>
        </>
      ) : null}
      {value ? <p className="wc-keyline os-t-mono-small">{C.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
