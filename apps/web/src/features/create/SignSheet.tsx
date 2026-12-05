/**
 * The signing step for a squadron. Order, which is the signing rule of PLAN section 3.3: the creation
 * is built on this device, `verifyPrepared` checks it against an intent made from the arguments the form
 * showed, the bytes are decoded again and must carry exactly that squadron, and only then does the hold
 * unlock. The wallet is asked after the hold, for exactly those bytes; what it returns must carry the
 * same message and the create key's signature.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { Address, CreateSquadronArgs } from "@opensquadron/contracts";
import { vaultPda } from "@opensquadron/txcheck";
import { Sheet, shortKey } from "@opensquadron/ui-web";
import { carriesSquadron, CreateStop, EndpointMismatchError, prepareCreation, readCreationFee, sameMessage, toBase64, toTransaction } from "./engine.ts";
import type { DeviceRpc, Fee, Prepared } from "./engine.ts";
import { HoldCreate } from "./HoldCreate.tsx";
import { feeText, lockText } from "./model.ts";
import { ADDED, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" }
  | { at: "ready"; value: Prepared; fee: Fee }
  | { at: "stopped"; message: string }
  | { at: "wallet"; value: Prepared; fee: Fee }
  | { at: "sending"; value: Prepared; fee: Fee }
  | { at: "failed"; value: Prepared; fee: Fee; message: string };

export function SignSheet(props: {
  open: boolean;
  onClose: () => void;
  rpc: DeviceRpc;
  args: CreateSquadronArgs;
  onCreated: (multisig: Address) => void;
}) {
  const { open, onClose, onCreated } = props;
  // What was shown when the person chose to create is what is built and checked; the form behind may
  // re-render, but a later render never changes what this step signs.
  const [frozen] = useState(() => ({ rpc: props.rpc, args: props.args }));
  const { rpc, args } = frozen;
  const wallet = useWallet();
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const run = useRef(0);

  const prepare = useCallback(async () => {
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
      setPhase({
        at: "stopped",
        message:
          error instanceof EndpointMismatchError ? ADDED.endpointsDisagree
          : error instanceof CreateStop ? (error.code === "unfunded" ? ADDED.unfunded : error.code === "tooLarge" ? ADDED.tooLarge : ADDED.feeFailedFix)
          : ADDED.feeFailedFix,
      });
    }
  }, [rpc, args]);

  useEffect(() => {
    if (open) void prepare();
    else run.current += 1;
  }, [open, prepare]);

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
        setPhase({ at: "sending", value, fee });
        const signature = await rpc.send(toBase64(signed));
        const status = await rpc.confirm(signature, { lastValidBlockHeight: value.prepared.lastValidBlockHeight });
        if (status.err !== null) throw new Error(ADDED.notSent);
        onClose();
        onCreated(value.multisig);
      } catch (error) {
        const message = error instanceof Error && error.message !== "" ? error.message : ADDED.notSent;
        setPhase({ at: "failed", value, fee, message });
      }
    },
    [wallet, rpc, onClose, onCreated, walletName],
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
    <Sheet open={open} onClose={onClose} dismissible={!busy} label={WORDS.title} title={WORDS.title} meta={value ? shortKey(value.multisig) : undefined} testId="s04-sign">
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
          <button type="button" className="os-btn os-btn--primary os-btn--wide s04-retry" onClick={() => void prepare()} data-testid="s04-sign-retry">{WORDS.tryAgain}</button>
        </>
      ) : null}
      {value ? <p className="s04-keyline os-t-mono-small">{WORDS.signsWith(walletName, shortKey(key))}</p> : null}
    </Sheet>
  );
}
