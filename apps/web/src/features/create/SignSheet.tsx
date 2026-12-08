/**
 * The signing step for a squadron. Order, which is the signing rule of PLAN section 3.3: the creation
 * is built on this device, `verifyPrepared` checks it against an intent made from the arguments the form
 * showed, the bytes are decoded again and must carry exactly that squadron, and only then does the hold
 * unlock. The wallet is asked after the hold, for exactly those bytes; what it returns must carry the
 * same message and the create key's signature.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Address, CreateSquadronArgs, Rpc, Sig } from "@opensquadron/contracts";
import { vaultPda } from "@opensquadron/txcheck";
import { Sheet, shortKey } from "@opensquadron/ui-web";
import { readErrorLine } from "../../app/index.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { BEHIND_RECHECK_DELAYS_MS, isEndpointBehindError } from "../../data/live/index.ts";
import { carriesSquadron, CreateStop, EndpointMismatchError, prepareCreation, readCreationFee, sameMessage, toBase64, toTransaction } from "./engine.ts";
import type { DeviceRpc, Fee, Prepared } from "./engine.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { feeText, lockText } from "./model.ts";
import { CREATE_EXPIRED_MESSAGE, sendAndConfirmCreate, signatureOf } from "./send.ts";
import type { PendingCreate } from "./send.ts";
import { ADDED, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared; fee: Fee }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared; fee: Fee }
  | { at: "sending"; value: Prepared; fee: Fee }
  | { at: "failed"; value: Prepared; fee: Fee; message: string; pending: PendingCreate | null };

export function SignSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  endpoints?: readonly [Rpc, Rpc];
  broadcast?: BroadcastPairClients;
  args: CreateSquadronArgs;
  pending?: PendingCreate | null;
  onPendingChange?: (pending: PendingCreate | null) => void;
  onCreated: (multisig: Address, signature?: Sig) => void;
}) {
  const { open } = props;
  const callbacks = useRef({
    onClose: props.onClose,
    onCreated: props.onCreated,
    onPendingChange: props.onPendingChange,
  });
  callbacks.current = {
    onClose: props.onClose,
    onCreated: props.onCreated,
    onPendingChange: props.onPendingChange,
  };
  // What was shown when the person chose to create is what is built and checked; the form behind may
  // re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ rpc: props.rpc, endpoints: props.endpoints, broadcast: props.broadcast, args: props.args }));
  const { rpc, endpoints, broadcast, args } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);
  const initialPending = useRef(props.pending ?? null);
  const sendAbort = useRef<AbortController | null>(null);
  const prepareTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearPrepareTimer = useCallback(() => {
    if (prepareTimer.current !== undefined) {
      clearTimeout(prepareTimer.current);
      prepareTimer.current = undefined;
    }
  }, []);

  const settle = useCallback(
    async (entry: PendingCreate, resumeOnly: boolean) => {
      const mine = ++run.current;
      sendAbort.current?.abort();
      const abort = new AbortController();
      sendAbort.current = abort;
      setPhase({ at: "sending", value: entry.value, fee: entry.fee });
      try {
        const outcome = await sendAndConfirmCreate({
          rpc,
          endpoints: endpoints ?? broadcast?.endpoints,
          checkBlockhashExpiry: broadcast?.checkBlockhashExpiry,
          signedB64: entry.signedB64,
          signature: entry.signature,
          multisig: entry.value.multisig,
          lastValidBlockHeight: entry.value.prepared.lastValidBlockHeight,
          resumeOnly,
          signal: abort.signal,
        });
        if (run.current !== mine || abort.signal.aborted) return;
        if (outcome.kind === "confirmed") {
          callbacks.current.onPendingChange?.(null);
          callbacks.current.onClose();
          callbacks.current.onCreated(entry.value.multisig, outcome.signature);
          return;
        }
        if (outcome.kind === "undecided") {
          callbacks.current.onPendingChange?.(entry);
          setPhase({ at: "failed", value: entry.value, fee: entry.fee, message: outcome.message, pending: entry });
          return;
        }
        // Proven not landed: preflight refused, on-chain error, or expired on both endpoints -> safe to rebuild.
        callbacks.current.onPendingChange?.(null);
        const message =
          outcome.kind === "expired" ? CREATE_EXPIRED_MESSAGE
          : outcome.kind === "preflightRefused" && outcome.message !== "" ? outcome.message
          : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, fee: entry.fee, message, pending: null });
      } catch (error) {
        if (run.current !== mine || abort.signal.aborted) return;
        // Keep the pending entry whenever a real signature was already produced so we never re-sign before expiry.
        const keep = entry.signature !== "" ? entry : null;
        callbacks.current.onPendingChange?.(keep);
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value: entry.value, fee: entry.fee, message, pending: keep });
      }
    },
    [rpc, endpoints, broadcast],
  );

  const prepare = useCallback(async (behindAttempt = 0) => {
    clearPrepareTimer();
    const mine = ++run.current;
    setPhase({ at: "preparing" });
    try {
      const [made, fee] = await Promise.all([prepareCreation(rpc, args), readCreationFee(rpc)]);
      if (run.current !== mine) return;
      if (!made.ok) {
        setPhase({ at: "stopped", message: made.refusal.message });
        return;
      }
      if (!carriesSquadron(made.value.checked, args, made.value.multisig)) {
        setPhase({ at: "stopped", message: ADDED.notCarried });
        return;
      }
      setPhase({ at: "ready", value: made.value, fee });
    } catch (error) {
      if (run.current !== mine) return;
      if (isEndpointBehindError(error) && behindAttempt < BEHIND_RECHECK_DELAYS_MS.length) {
        const delay = BEHIND_RECHECK_DELAYS_MS[behindAttempt]!;
        prepareTimer.current = setTimeout(() => {
          prepareTimer.current = undefined;
          if (run.current === mine) void prepare(behindAttempt + 1);
        }, delay);
        return;
      }
      setPhase({
        at: "stopped",
        message:
          error instanceof EndpointMismatchError ? ADDED.endpointsDisagree
          : error instanceof CreateStop ? (error.code === "unfunded" ? ADDED.unfunded : error.code === "tooLarge" ? ADDED.tooLarge : ADDED.feeFailedFix)
          : readErrorLine(error, ADDED.feeFailedFix),
      });
    }
  }, [rpc, args, clearPrepareTimer]);

  useEffect(() => {
    if (open) {
      const existing = initialPending.current;
      initialPending.current = null;
      if (existing) void settle(existing, true);
      else void prepare();
    } else {
      run.current += 1;
      clearPrepareTimer();
      sendAbort.current?.abort();
    }
    return () => {
      clearPrepareTimer();
      sendAbort.current?.abort();
    };
  }, [open, prepare, settle, clearPrepareTimer]);

  const walletName = wallet.wallet?.adapter.name ?? "";
  const sign = useCallback(
    async (value: Prepared, fee: Fee) => {
      setPhase({ at: "wallet", value, fee });
      try {
        let signed;
        try {
          if (!wallet.signTransaction) throw new Error("no signer");
          signed = await wallet.signTransaction(toTransaction(value.prepared));
        } catch {
          throw new Error(WORDS.walletRefused(walletName));
        }
        if (!sameMessage(value, signed)) throw new Error(ADDED.walletChanged);
        const sig = signatureOf(signed);
        if (sig === null && (endpoints !== undefined || typeof rpc.checkBlockhashExpiry === "function")) {
          throw new Error(ADDED.walletChanged);
        }
        const entry: PendingCreate = { value, fee, signedB64: toBase64(signed), signature: sig ?? "" };
        callbacks.current.onPendingChange?.(entry);
        await settle(entry, false);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value, fee, message, pending: null });
      }
    },
    [wallet, rpc, endpoints, settle, walletName],
  );

  const busy = phase.at === "wallet" || phase.at === "sending";
  const value = phase.at === "ready" || phase.at === "wallet" || phase.at === "sending" || phase.at === "failed" ? phase.value : null;
  const fee = phase.at === "ready" || phase.at === "wallet" || phase.at === "sending" || phase.at === "failed" ? phase.fee : null;
  // What the sheet states is read back from the checked bytes, not from the form.
  const carried = value?.checked.squads[0]?.decoded;
  const create = carried?.name === "multisig_create_v2" ? carried.args : null;
  const collector = create === null || value === null ? "" : create.rentCollector === null ? WORDS.none : create.rentCollector === vaultPda(value.multisig, 0) ? WORDS.vault0 : shortKey(create.rentCollector);
  const key = wallet.publicKey?.toBase58() ?? args.creator;

  return (
    <Sheet open={open} onClose={props.onClose} dismissible={!busy} label={WORDS.title} title={WORDS.title} meta={value ? shortKey(value.multisig) : undefined} testId="s04-sign">
      {phase.at === "preparing" ? <div className="s04-status" role="status" data-testid="s04-sign-preparing">{ADDED.preparing}</div> : null}
      {phase.at === "stopped" ? <div className="os-block" role="alert" data-testid="s04-sign-stopped">{phase.message}</div> : null}
      {create !== null && fee !== null ? (
        <dl className="s04-kv" data-testid="s04-sign-summary">
          <dt>{WORDS.members}</dt>
          <dd data-numeric="">{ADDED.summaryMembers(create.members.length)}</dd>
          <dt>{WORDS.threshold}</dt>
          <dd data-numeric="">{`${create.threshold} of ${create.members.filter((m) => (m.mask & 2) !== 0).length}`}</dd>
          <dt>{WORDS.timeLock}</dt>
          <dd data-numeric="">{lockText(create.timeLock)}</dd>
          <dt>{WORDS.rentCollector}</dt>
          <dd>{collector}</dd>
          <dt>{WORDS.creationFee}</dt>
          <dd data-numeric="">{feeText(fee.sol)}</dd>
        </dl>
      ) : null}
      {phase.at === "ready" ? <HoldCreate label={ADDED.holdCreate} accessible={`${ADDED.holdCreate} squadron`} onConfirm={() => void sign(phase.value, phase.fee)} waitForSheet testId="s04-hold" /> : null}
      {phase.at === "wallet" ? <div className="os-block" role="status" data-testid="s04-sign-wallet">{ADDED.confirmInWallet(walletName)}</div> : null}
      {phase.at === "sending" ? <div className="os-block" role="status" data-testid="s04-sign-sending">{ADDED.sending}</div> : null}
      {phase.at === "failed" ? (
        <>
          <div className="os-block s04-failed" role="alert" data-testid="s04-sign-failed">
            <span>{phase.message}</span>
          </div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide s04-retry" onClick={() => void (phase.pending ? settle(phase.pending, true) : prepare())} data-testid="s04-sign-retry">{WORDS.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s04-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
