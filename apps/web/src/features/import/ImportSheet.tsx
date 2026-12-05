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
import { navigate } from "../../app/index.ts";
import { sameMessage, toBase64, toTransaction } from "../send/engine.ts";
import type { DeviceRpc, Prepared } from "../send/engine.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { carriedActions, EndpointMismatchError, ImportStop, prepareImport } from "./plan.ts";
import type { ImportInput, PlannedImport } from "./plan.ts";
import { showToast } from "./toast.ts";
import { STATES, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared; titles: string[] }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared; titles: string[] }
  | { at: "sending"; value: Prepared; titles: string[] }
  | { at: "failed"; value: Prepared; titles: string[]; message: string };

export function ImportSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  input: ImportInput;
  planned: PlannedImport;
  alsoApprove: boolean;
  /** The multisig the route names, for the proposal link. */
  routeMultisig: string;
}) {
  const { open, onClose, alsoApprove, routeMultisig } = props;
  // What was shown when the person chose to create is what is built and checked; the screen behind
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
      setPhase({ at: "stopped", message: error instanceof EndpointMismatchError ? STATES.endpointsDisagree : error instanceof ImportStop ? error.message : STATES.loadFailed });
    }
  }, [rpc, input, planned, alsoApprove]);

  useEffect(() => {
    if (open) void prepare();
    else run.current += 1;
  }, [open, prepare]);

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
        setPhase({ at: "sending", value, titles });
        const signature = await rpc.send(toBase64(signed));
        const status = await rpc.confirm(signature, { lastValidBlockHeight: value.prepared.lastValidBlockHeight });
        if (status.err !== null) throw new Error(STATES.notSent);
        showToast(WORDS.created(value.intent.transactionIndex ?? ""));
        onClose();
        navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${value.intent.transactionIndex ?? ""}`);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : STATES.notSent;
        setPhase({ at: "failed", value, titles, message });
      }
    },
    [wallet, rpc, onClose, routeMultisig],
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
          <button type="button" className="os-btn os-btn--primary os-btn--wide im-retry" onClick={() => void prepare()} data-testid="s14-sign-retry">{STATES.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="im-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
