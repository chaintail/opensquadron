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
import { assetLabel, navigate } from "../../app/index.ts";
import {
  carriedTransfer, isEndpointMismatch, prepareCreate, sameMessage, SendStop, toBase64, toTransaction,
} from "./engine.ts";
import type { DeviceRpc, PlannedTransfer, Prepared, TransferInput } from "./engine.ts";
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
  | { at: "failed"; value: Prepared | null; message: string };

export function CreateSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  input: TransferInput;
  planned: PlannedTransfer;
  alsoApprove: boolean;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, alsoApprove, routeMultisig } = props;
  // What was shown when the person chose to create is what is built and checked; the form behind
  // may re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ rpc: props.rpc, input: props.input, planned: props.planned }));
  const { rpc, input, planned } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);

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
      setPhase({ at: "stopped", message: isEndpointMismatch(error) ? ADDED.endpointsDisagree : error instanceof SendStop ? error.message : ADDED.loadFailed });
    }
  }, [rpc, input, planned, alsoApprove]);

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
          throw new Error(ADDED.walletClosed);
        }
        if (!sameMessage(value.prepared, signed)) throw new Error(ADDED.walletChanged);
        setPhase({ at: "sending", value });
        const signature = await rpc.send(toBase64(signed));
        const status = await rpc.confirm(signature, { lastValidBlockHeight: value.prepared.lastValidBlockHeight });
        if (status.err !== null) throw new Error(ADDED.notSent);
        showToast(WORDS.created(value.intent.transactionIndex ?? ""));
        onClose();
        navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${value.intent.transactionIndex ?? ""}`);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value, message });
      }
    },
    [wallet, rpc, onClose, routeMultisig],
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
          <button type="button" className="os-btn os-btn--primary os-btn--wide s07-retry" onClick={() => void prepare()} data-testid="s07-sign-retry">{ADDED.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s07-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
