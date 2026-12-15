import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useWallet } from "@solana/wallet-adapter-react";
import type { SimulationCheck } from "@opensquadron/contracts";
import { forgetSharedReads } from "@opensquadron/solana";
import { Button, NBSP, Sheet, Tag } from "@opensquadron/ui-web";
import { navigate, readErrorLine, useSettings } from "../../app/index.ts";
import { sameConnection, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { BROADCAST_EXPIRED_MESSAGE } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { readSubmission, RECEIPT_REQUIRED, reserveSubmission, transferReceipt } from "../send/pending.ts";
import { clearReceipt, matchSubmission, ReceiptError, settleReceipt } from "../send/settlement.ts";
import { isEndpointMismatch, toTransaction, verifiedReply } from "../send/engine.ts";
import type { DeviceRpc, PreparedTransfer as Prepared } from "../send/engine.ts";
import { networkFee } from "../send/model.ts";
import { HoldCreate } from "../send/HoldCreate.tsx";
import { Actions, FullKey, VaultChanges } from "./Details.tsx";
import { broadcastPreparedImport, ImportStop, prepareImport, recheckImport } from "./plan.ts";
import type { ImportInput, PendingImport, PlannedImport } from "./plan.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { grantCurrent } from "./request.ts";
import type { AppGrant, AppResult } from "./request.ts";
import { showToast } from "./toast.ts";
import { STATES, WORDS } from "./words.ts";

export interface ImportReview {
  rpc: DeviceRpc;
  broadcast?: BroadcastPairClients;
  input: ImportInput;
  planned: PlannedImport;
  check: SimulationCheck;
  alsoApprove: boolean;
  walletName: string;
  routeMultisig: string;
  network: string;
  signatures: number;
  origin?: string;
}

type Phase =
  | { at: "preparing" }
  | { at: "stopped"; message: string }
  | { at: "ready" | "checking" | "wallet" | "sending"; value: Prepared }
  | { at: "pending"; message: string };

const CHANGED = "The wallet, connection or review changed. Check the transaction again.";
const pendingMessage = "Check this signature before creating another proposal.";
function stopMessage(error: unknown): string {
  return isEndpointMismatch(error) ? STATES.endpointsDisagree
    : error instanceof ImportStop || error instanceof SigningNetworkError ? error.message : readErrorLine(error, "Couldn’t verify the proposal. Try again.");
}

/** A review owns its input and connection until closed. A late wallet result cannot start a send. */
export function ImportSheet(props: {
  review: ImportReview;
  current: boolean;
  onClose: () => void;
  onRefresh: () => void;
  receiptKey: string;
  onPendingChange: () => void;
  grant?: AppGrant | undefined;
  onResult?: ((result: AppResult) => void) | undefined;
}) {
  const { review, current, receiptKey } = props;
  const { rpc, broadcast, input, planned, alsoApprove, routeMultisig, check, walletName, network, signatures } = review;
  const queries = useQueryClient();
  const wallet = useWallet();
  const signing = useReviewSigner();
  const { settings } = useSettings();
  const connection = useRef(settings);
  const latestSettings = useRef(settings);
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const callbacks = useRef(props);
  const adapter = useRef(wallet.wallet?.adapter);
  const latest = useRef(wallet);
  const serial = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const reportTo = useRef(props.onResult);
  const reported = useRef(false);
  useLayoutEffect(() => {
    callbacks.current = props;
    latest.current = wallet;
    latestSettings.current = settings;
  });

  function matches() {
    // The signing session belongs to the reviewed request. A returning
    // account may still check its existing receipt below.
    return signing.current() && callbacks.current.current && grantCurrent(props.grant) && sameWallet();
  }

  function sameWallet() {
    const active = latest.current.wallet?.adapter;
    return sameConnection(connection.current, latestSettings.current) && active && active === adapter.current && active.name === walletName &&
      active.connected && active.publicKey?.toBase58() === input.creator && latest.current.connected &&
      !latest.current.disconnecting && latest.current.publicKey?.toBase58() === input.creator && !!latest.current.signTransaction;
  }

  function cancel() {
    serial.current++;
    controller.current?.abort();
  }
  useLayoutEffect(() => cancel, []);

  useEffect(() => {
    const mine = ++serial.current;
    if (!matches() || (review.origin && alsoApprove)) {
      setPhase({ at: "stopped", message: CHANGED });
      return;
    }
    void prepareImport(rpc, input, planned, alsoApprove).then((made) => {
      if (serial.current !== mine) return;
      if (!made.ok) setPhase({ at: "stopped", message: "stop" in made ? made.stop.message : made.refusal.message });
      else setPhase({ at: "ready", value: made.value });
    }).catch((error) => {
      if (serial.current === mine) setPhase({ at: "stopped", message: stopMessage(error) });
    });
  }, [rpc, input, planned, alsoApprove, walletName]);

  useLayoutEffect(() => {
    if (phase.at === "sending" && (!sameWallet() || !grantCurrent(props.grant))) {
      cancel();
      callbacks.current.onClose();
      return;
    }
    if (phase.at !== "sending" && phase.at !== "pending" && phase.at !== "stopped" && (!current || !matches())) {
      cancel();
      setPhase({ at: "stopped", message: CHANGED });
    }
  });

  async function sign(value: Prepared) {
    if (locked.current) return;
    locked.current = true;
    const mine = ++serial.current;
    setPhase({ at: "checking", value });
    try {
      if (!matches()) throw new ImportStop("changed", CHANGED);
      await recheckImport(rpc, input, planned, alsoApprove, check, value, broadcast);
      if (mine !== serial.current) return;
      if (!matches()) throw new ImportStop("changed", CHANGED);
      if (readSubmission(receiptKey).kind !== "empty") {
        callbacks.current.onPendingChange();
        throw new ImportStop("changed", RECEIPT_REQUIRED);
      }
    } catch (error) {
      if (mine === serial.current) setPhase({ at: "stopped", message: stopMessage(error) });
      return;
    }
    setPhase({ at: "wallet", value });
    let entry: PendingImport;
    try {
      const request = signing.signTransaction;
      if (!request || !matches()) throw new ImportStop("changed", CHANGED);
      const transaction = bindTransactionGuard(toTransaction(value.prepared), () =>
        serial.current === mine && !!matches() && readSubmission(receiptKey).kind === "empty");
      const signed = await request(transaction).catch((err) => {
        if (err instanceof SigningNetworkError) throw err;
        throw new ImportStop("changed", STATES.walletClosed);
      });
      if (mine !== serial.current) return;
      if (!matches()) throw new ImportStop("changed", CHANGED);
      const verified = verifiedReply(value, input.creator, signed);
      if (!verified) throw new ImportStop("changed", STATES.walletChanged);
      entry = verified;
    } catch (error) {
      if (mine === serial.current) setPhase({ at: "stopped", message: error instanceof ImportStop || error instanceof SigningNetworkError ? error.message : STATES.walletChanged });
      return;
    }

    // The prompt may have remained open while permissions, balances or destination accounts changed.
    const stillCurrent = () => mine === serial.current && Boolean(matches());
    setPhase({ at: "checking", value });
    try {
      await recheckImport(rpc, input, planned, alsoApprove, check, value, broadcast);
      if (!stillCurrent()) throw new ImportStop("changed", CHANGED);
      await verifySigningNetwork(connection.current);
      if (!stillCurrent()) throw new ImportStop("changed", CHANGED);
      if (!await reserveSubmission(receiptKey, entry, stillCurrent)) {
        if (stillCurrent()) callbacks.current.onPendingChange();
        throw new ImportStop("changed", RECEIPT_REQUIRED);
      }
      if (!stillCurrent()) {
        clearReceipt(receiptKey, transferReceipt(entry));
        throw new ImportStop("changed", CHANGED);
      }
    } catch (error) {
      if (mine === serial.current) setPhase({ at: "stopped", message: stopMessage(error) });
      return;
    }

    // Only this newly verified submission belongs to the site. Resuming a prior receipt never calls it.
    const index = value.intent.transactionIndex!;
    const report = (status: AppResult["status"]) => {
      if (!review.origin || !grantCurrent(props.grant) || reported.current || mine !== serial.current || !sameWallet()) return;
      reported.current = true;
      try { reportTo.current?.({ status, index }); }
      catch { /* A closed client cannot turn a broadcast into a retry. */ }
    };
    const pending = (message = pendingMessage) => {
      if (!review.origin) {
        setPhase({ at: "pending", message });
        return;
      }
      if (message !== pendingMessage) showToast(message, 6_000);
      report("pending");
      navigate(`/s/${encodeURIComponent(routeMultisig)}/import?vault=${input.vaultIndex}`);
    };

    // The public receipt is durable. After navigation only status checks can resume.
    const abort = new AbortController();
    controller.current = abort;
    callbacks.current.onPendingChange();
    setPhase({ at: "sending", value });
    const receipt = transferReceipt(entry);
    const active = () => mine === serial.current && !abort.signal.aborted && !!sameWallet() && grantCurrent(props.grant);
    function currentStatus() {
      if (active()) return true;
      if (mine === serial.current && !abort.signal.aborted) {
        callbacks.current.onPendingChange();
        callbacks.current.onClose();
      }
      return false;
    }
    try {
      const result = await settleReceipt({
        key: receiptKey, receipt, settings: connection.current, current: active, resumeOnly: false,
        broadcast: () => broadcastPreparedImport({
          rpc, broadcast, signedB64: entry.signedB64, signature: entry.signature,
          lastValidBlockHeight: receipt.lastValidBlockHeight, signal: abort.signal,
        }),
      });
      if (!currentStatus()) return;
      if (result.state === "undecided" || result.state === "cancelled") {
        pending();
        return;
      }
      callbacks.current.onPendingChange();
      if (result.state === "confirmed") {
        forgetSharedReads();
        void queries.invalidateQueries({ queryKey: ["opensquadron", "data"] });
        showToast(WORDS.created(index));
        callbacks.current.onClose();
        report("submitted");
        navigate(`/s/${encodeURIComponent(routeMultisig)}/proposals/${index}`);
      } else {
        const message = result.state === "expired" ? BROADCAST_EXPIRED_MESSAGE : "Proposal creation failed. Check the wallet balance and try again.";
        setPhase({ at: "stopped", message });
      }
    } catch (error) {
      if (!currentStatus()) return;
      if (!matchSubmission(readSubmission(receiptKey), receipt)) {
        callbacks.current.onPendingChange();
        callbacks.current.onClose();
        return;
      }
      pending(error instanceof SigningNetworkError || error instanceof ReceiptError ? error.message : pendingMessage);
    }
  }

  const value = "value" in phase ? phase.value : null;
  const holdLabel = alsoApprove ? STATES.holdCreateApprove : STATES.holdCreate;
  const name = alsoApprove ? WORDS.createApprove : WORDS.create;
  const close = () => { cancel(); props.onClose(); };
  return (
    <Sheet open onClose={close} dismissible={!review.origin || phase.at !== "sending"}
      label={name} title={name} meta={value ? `#${value.intent.transactionIndex}` : undefined} testId="s14-sign">
      {review.origin && <div className="im-app-site os-block">
        <span className="os-t-caption">Requested by</span>
        <bdi className="os-t-label" dir="ltr" data-testid="s14-review-origin">{review.origin}</bdi>
      </div>}
      {phase.at === "preparing" && <div className="im-status" role="status" data-testid="s14-sign-preparing">{STATES.preparing}</div>}
      {phase.at === "stopped" && <>
        <div className="os-block" role="alert" data-testid="s14-sign-stopped">{phase.message}</div>
        <Button wide onClick={() => { close(); props.onRefresh(); }} testId="s14-sign-retry">{WORDS.simulateAgain}</Button>
      </>}
      {value && <>
        <p className="im-tags"><Tag id="simulatedAsVault" /> {network}</p>
        <p className="os-t-body">{alsoApprove ? "Create this proposal and cast your approval." : "Create this proposal for member review."} Execution is a separate step.</p>
        <FullKey label="Squadron" address={input.multisig} />
        <FullKey label={`Vault ${input.vaultIndex}`} address={planned.analysis.vault} />
        <Actions analysis={planned.analysis} planned={planned} check={check} signatures={signatures} compressed={value.intent.payloadHash === planned.analysis.lookupPayloadHash} />
        <VaultChanges planned={planned} check={check} />
        <dl className="im-kv os-t-caption">
          <dt>{WORDS.fee}</dt><dd>{networkFee(value.checked.computeBudget.priorityFeeLamports)}{NBSP}SOL</dd>
          <dt>{WORDS.rent} (simulated)</dt><dd>{value.proposalRent}{NBSP}SOL</dd>
        </dl>
        <FullKey label={`Proposal signer and fee payer · ${walletName}`} address={input.creator} />
      </>}
      {phase.at === "ready" && <HoldCreate label={holdLabel} accessible={holdLabel} onConfirm={() => void sign(phase.value)} waitForSheet testId="s14-hold" />}
      {phase.at === "checking" && <div className="os-block" role="status" data-testid="s14-rechecking">Rechecking accounts and simulation…</div>}
      {phase.at === "wallet" && <div className="os-block" role="status" data-testid="s14-sign-wallet">{STATES.confirmInWallet(walletName)}</div>}
      {phase.at === "sending" && <div className="os-block" role="status" data-testid="s14-sign-sending">{STATES.sending}</div>}
      {phase.at === "pending" && <>
        <div className="os-block" role="status" data-testid="s14-sign-pending">{phase.message}</div>
        <Button wide onClick={close}>View signature</Button>
      </>}
    </Sheet>
  );
}
