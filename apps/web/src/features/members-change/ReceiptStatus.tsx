import { useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button } from "@opensquadron/ui-web";
import { navigate, useSettings } from "../../app/index.ts";
import { SigningNetworkError } from "../../app/cluster.ts";
import type { Submission } from "../send/receipt.ts";
import { ReceiptError, settleReceipt } from "../send/settlement.ts";
import { broadcastPreparedConfig } from "./engine.ts";
import type { Device } from "./engine.ts";

export function configReceiptKey(network: string, multisig: string, creator: string) {
  return `opensquadron.members.pending.v1:${network}:${multisig}:${creator}`;
}

/** A change of permissions may block the next proposal, but never requires signing to look up the last one. */
export function ReceiptStatus({ device, creator, multisig, receiptKey, receipt, refresh, failed }: {
  device: Device | null;
  creator: string;
  multisig: string;
  receiptKey: string;
  receipt: Submission;
  refresh: () => void;
  failed: () => void;
}) {
  const { settings } = useSettings();
  const adapter = useWallet().wallet?.adapter;
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const running = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setChecking(false);
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, [device, creator, receiptKey, settings, adapter]);
  async function check() {
    if (!device || running.current) return;
    const abort = new AbortController();
    running.current = abort;
    setChecking(true);
    setProblem("");
    const current = () => !abort.signal.aborted && adapter?.connected === true && adapter.publicKey?.toBase58() === creator;
    try {
      const outcome = await settleReceipt({
        key: receiptKey, settings, receipt, current, resumeOnly: true,
        broadcast: () => broadcastPreparedConfig({
          device, signedB64: "", signature: receipt.signature, lastValidBlockHeight: receipt.lastValidBlockHeight,
          resumeOnly: true, signal: abort.signal,
        }),
      });
      if (!current()) return;
      if (outcome.state === "confirmed") {
        refresh();
        navigate(`/s/${encodeURIComponent(multisig)}/proposals/${receipt.index}`);
      } else if (outcome.state === "failed" || outcome.state === "expired") {
        failed();
      } else {
        setProblem("Confirmation is still pending. Check again before proposing another change.");
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      refresh();
      setProblem(error instanceof SigningNetworkError || error instanceof ReceiptError
        ? error.message : "Couldn’t confirm this proposal. Check the network and try again.");
    } finally {
      if (running.current === abort) {
        running.current = null;
        setChecking(false);
      }
    }
  }
  return (
    <>
      <p className="os-t-caption" role="status" data-testid="wc-pending">
        {problem || (device ? `Check proposal #${receipt.index} before creating another change.` : "Connect two RPC providers in Settings to check this proposal.")}
      </p>
      <Button tone="primary" wide disabled={!device || checking} onClick={() => void check()} testId="wc-check-status">
        {checking ? "Checking…" : "Check proposal status"}
      </Button>
    </>
  );
}
