import { useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, KeyText, KitStyles } from "@opensquadron/ui-web";
import { explorerUrl, Link, navigate, useSettings } from "../../app/index.ts";
import { sameConnection, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { loadSettings } from "../../app/SettingsProvider.tsx";
import { onWalletChange, walletCurrent } from "../connect/walletCurrent.ts";
import type { ChainState } from "./chain.ts";
import { networkName } from "./Review.tsx";
import { clearReceipt, loadReceipt, reconcile, sameReceipt } from "./recovery.ts";
import type { CreationReceipt } from "./recovery.ts";
import { CREATE_EXPIRED_MESSAGE, CREATE_UNDECIDED_MESSAGE } from "./send.ts";
import { ADDED, WORDS } from "./words.ts";

export function Receipt({ ticket, confirmed, chain, saved, onCreated, onClosed }: {
  ticket: CreationReceipt;
  confirmed: boolean;
  saved: boolean;
  chain: ChainState;
  onCreated: (receipt: CreationReceipt) => void;
  onClosed: (message: string) => void;
}) {
  const { settings } = useSettings();
  const adapter = useWallet().wallet?.adapter;
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setChecking(false);
    heading.current?.focus();
    return () => { active.current?.abort(); active.current = null; };
  }, [ticket, confirmed, chain, adapter]);
  async function check() {
    if (checking || active.current || chain.status !== "ready") return;
    const controller = new AbortController();
    active.current = controller;
    setChecking(true);
    setProblem("");
    const changed = "Your connection or wallet changed. Reopen this screen to check status.";
    const unsubscribe = onWalletChange(adapter, ticket.creator, () => {
      if (active.current === controller) {
        controller.abort();
        setProblem(changed);
      }
    });
    const current = () => !controller.signal.aborted && ticket.network === settings.network &&
      walletCurrent(adapter, ticket.creator) && sameConnection(settings, loadSettings()) && sameReceipt(loadReceipt(ticket), ticket);
    try {
      if (!current()) { setProblem(changed); return; }
      await verifySigningNetwork(settings);
      if (!current()) { setProblem(changed); return; }
      const result = await reconcile(ticket, {
        rpc: chain.rpc, endpoints: chain.endpoints, checkBlockhashExpiry: chain.broadcast?.checkBlockhashExpiry,
        signal: controller.signal, timeoutMs: 8_000,
      });
      if (!current()) return;
      // A provider can change networks behind an unchanged URL while we wait for status.
      // Recheck both before recording success or releasing this receipt for a retry.
      if (result.kind !== "undecided") {
        await verifySigningNetwork(settings);
        if (!current()) return;
      }
      if (result.kind === "confirmed") onCreated(ticket);
      else if (result.kind !== "undecided" && clearReceipt(ticket)) {
        onClosed(result.kind === "expired" ? CREATE_EXPIRED_MESSAGE : "The transaction failed. Review your balance before trying again.");
      } else setProblem(CREATE_UNDECIDED_MESSAGE);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof SigningNetworkError ? error.message : CREATE_UNDECIDED_MESSAGE);
    } finally {
      unsubscribe();
      if (active.current === controller) { active.current = null; setChecking(false); }
    }
  }
  return (
    <div className="s04 s04--result" data-testid="s04" data-state={confirmed ? "created" : "pending"}>
      <KitStyles />
      <section className="os-card s04-result" aria-labelledby="s04-result-title" data-testid={confirmed ? "s04-result" : "s04-pending"}>
        <p className="os-t-placard s04-sub">{networkName(ticket.network)}{ticket.label ? ` · ${ticket.label}` : ""}</p>
        <h1 className="os-t-title" ref={heading} tabIndex={-1} id="s04-result-title">{confirmed ? WORDS.created : "Check your creation"}</h1>
        <p className="os-t-body s04-sub">{confirmed
          ? saved ? "Both providers confirmed this squadron. It’s saved on this device." : "Both providers confirmed this squadron. Copy its address before closing this tab."
          : "A creation request is still open. Check it here without signing or sending another transaction."}</p>
        <div className="s04-receipt-address">
          <p className="os-t-placard s04-label">{ADDED.newAddress}</p>
          <KeyText value={ticket.multisig} full testId="s04-result-address" />
        </div>
        <details className="s04-details">
          <summary>Transaction details</summary>
          <p className="os-t-label">Signature</p>
          <KeyText value={ticket.signature} full testId="s04-result-signature" />
          <p className="os-t-label">Paying wallet</p>
          <KeyText value={ticket.creator} full />
          <a className="s04-explorer" href={explorerUrl(settings, "tx", ticket.signature)} target="_blank" rel="noopener noreferrer">View transaction in explorer</a>
        </details>
        {problem && <p role="alert" className="os-t-label">{problem}</p>}
        {confirmed
          ? <Button tone="primary" wide testId="s04-open" onClick={() => {
              clearReceipt(ticket);
              navigate(`/s/${encodeURIComponent(ticket.multisig)}`);
            }}>{WORDS.openSquadron}</Button>
          : chain.status === "ready"
            ? <Button tone="primary" wide testId="s04-check-status" loading={checking} disabled={checking} onClick={() => void check()}>{checking ? "Checking…" : "Check status"}</Button>
            : <Link to="/settings" className="os-btn os-btn--primary">{ADDED.openSettings}</Link>}
        {confirmed && <Button tone="quiet" wide onClick={() => {
          if (clearReceipt(ticket) || loadReceipt(ticket) === null) onClosed("");
          else setProblem("Your browser couldn’t clear the previous record. Open your squadron to confirm it first.");
        }}>Create another</Button>}
      </section>
    </div>
  );
}
