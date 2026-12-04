/**
 * The signing step for a config proposal. Order, which is the signing rule of PLAN section 3.3: the
 * squadron is read again from two endpoints, the proposal transaction is built on this device,
 * `verifyPrepared` checks it against what the screen showed, the actions are decoded again from the
 * checked bytes and must be those shown, and only then does the hold unlock. The wallet is asked
 * after the hold, for exactly those bytes; what it returns must carry the same message.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { describe, describeConfigActions } from "@opensquadron/decode";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { Sheet, shortKey } from "@opensquadron/ui-web";
import { navigate } from "../../app/index.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { payerSigned } from "../sign/intent.ts";
import { ChangeStop, EndpointMismatchError, prepareCreate, sameMessage, toBase64, toTransaction } from "./engine.ts";
import type { CreateInput, Device, Known, Prepared } from "./engine.ts";
import { shorten } from "./model.ts";
import { showToast } from "./toast.ts";
import { C } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared }
  | { at: "sending"; value: Prepared }
  | { at: "failed"; value: Prepared | null; message: string };

export function CreateSheet(props: {
  open: boolean;
  onClose: () => void;
  device: Device;
  known: Known;
  input: CreateInput;
  /** The squadron as it was shown: the "before" of the actions the sheet decodes again. */
  snapshot: SquadronSnapshot;
  nameOf: (key: Address) => string;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, routeMultisig, nameOf } = props;
  // What was shown when the person chose to create is what is built and checked; the form behind may
  // re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ device: props.device, known: props.known, input: props.input, snapshot: props.snapshot }));
  const { device, known, input, snapshot } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);

  const prepare = useCallback(async () => {
    const mine = ++run.current;
    setPhase({ at: "preparing" });
    try {
      const made = await prepareCreate(device, known, input);
      if (run.current !== mine) return;
      if (!made.ok) {
        setPhase({ at: "stopped", message: "stop" in made ? made.stop.message : made.refusal.message });
        return;
      }
      setPhase({ at: "ready", value: made.value });
    } catch (error) {
      if (run.current !== mine) return;
      setPhase({ at: "stopped", message: error instanceof EndpointMismatchError ? C.endpointsDisagree : error instanceof ChangeStop ? error.message : C.loadFailed });
    }
  }, [device, known, input]);

  useEffect(() => {
    if (open) void prepare();
    else run.current += 1;
  }, [open, prepare]);

  const sign = useCallback(
    async (value: Prepared) => {
      setPhase({ at: "wallet", value });
      try {
        let signed;
        try {
          if (!wallet.signTransaction) throw new Error("no signer");
          signed = await wallet.signTransaction(toTransaction(value.prepared));
        } catch {
          throw new Error(C.walletClosed);
        }
        // The same message, and the fee payer's signature in it: the sign sheet's rule.
        if (!sameMessage(value.prepared, signed) || !payerSigned(signed.serialize())) throw new Error(C.walletChanged);
        setPhase({ at: "sending", value });
        const signature = await device.rpc.send(toBase64(signed), { maxRetries: 0 });
        const status = await device.rpc.confirm(signature, { lastValidBlockHeight: value.prepared.lastValidBlockHeight });
        if (status.err !== null) throw new Error(C.notSent);
        const index = value.intent.transactionIndex ?? "";
        showToast(C.created(index));
        onClose();
        navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${index}`);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : C.notSent;
        setPhase({ at: "failed", value, message });
      }
    },
    [wallet, device, onClose, routeMultisig],
  );

  const busy = phase.at === "wallet" || phase.at === "sending";
  const walletName = wallet.wallet?.adapter.name ?? "";
  const key = wallet.publicKey?.toBase58() ?? input.creator;
  const value = phase.at === "ready" || phase.at === "wallet" || phase.at === "sending" || phase.at === "failed" ? phase.value : null;
  // What the checked bytes carry, worded by the same table as the screen.
  const carried = value ? describeConfigActions(value.carried, snapshot) : [];
  const index = value?.intent.transactionIndex ?? null;
  const holdLabel = input.alsoApprove ? C.holdCreateApprove : C.holdCreate;
  const title = input.alsoApprove ? C.createApprove : C.create;
  const heading = carried.length === 0 ? undefined : carried.length === 1 ? describe(carried[0]!).title : `${carried.length} changes`;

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
            </li>
          ))}
        </ol>
      ) : null}
      {phase.at === "ready" ? <HoldCreate label={holdLabel} accessible={holdLabel} onConfirm={() => void sign(phase.value)} testId="wc-hold" /> : null}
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
            <span>{C.notSent}</span>
            <span className="os-t-caption">{phase.message}</span>
          </div>
          <button type="button" className="os-btn os-btn--primary os-btn--wide wc-retry" onClick={() => void prepare()} data-testid="wc-sign-retry">
            {C.tryAgain}
          </button>
        </>
      ) : null}
      {value ? <p className="wc-keyline os-t-mono-small">{C.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
