import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { navigate, useIdentity, useSettings } from "../../app/index.ts";
import { SigningNetworkError } from "../../app/cluster.ts";
import { ReceiptError } from "../send/settlement.ts";
import {
  CHANGED_RECEIPT, checkReceipt, clearReceipt, parseReceipt, rawReceipt, receiptKey, saveReceipt,
  matchesReceipt, receiptProblem, withReceiptLock, type Receipt, type ReceiptSource,
} from "./engine/receipt.ts";

function subscribe(refresh: () => void) {
  window.addEventListener(CHANGED_RECEIPT, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(CHANGED_RECEIPT, refresh);
    window.removeEventListener("storage", refresh);
  };
}

export function useReceipt(multisig: string, setup = false) {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const adapter = useWallet().wallet?.adapter;
  const key = receiptKey(multisig, setup);
  // The lock stays squad-wide, but a request and its result belong to one connection.
  const account = identity.mode === "none" ? null : identity.key;
  const session = useMemo(() => Symbol(), [key, identity.mode, account, adapter,
    settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary]);
  const activeSession = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    activeSession.current = session;
    return () => { activeSession.current = null; };
  }, [session]);
  const current = () => activeSession.current === session && settings.network === "mainnet-beta" &&
    (identity.mode !== "wallet" || !!adapter?.connected && adapter.publicKey?.toBase58() === account);
  const raw = useSyncExternalStore(subscribe, () => settings.network === "mainnet-beta" ? rawReceipt(key) : null, () => null);
  const pending = parseReceipt(raw, key);
  const [settled, setSettled] = useState<{ session: symbol; entry: Receipt; confirmed: boolean } | null>(null);
  const [issue, setIssue] = useState<{ session: symbol; signature: string; message: string } | null>(null);
  useLayoutEffect(() => {
    if (raw !== null) setSettled(null);
    else setIssue(null);
  }, [raw, session]);
  const matches = (entry: Receipt) => current() && matchesReceipt(key, entry);
  const note = (entry: Receipt, error: unknown) => {
    if (!matches(entry)) return;
    const message = error instanceof SigningNetworkError || error instanceof ReceiptError ? error.message :
      "Confirmation is still unavailable. Check again before creating another proposal.";
    setIssue({ session, signature: entry.signature, message });
  };
  return {
    key, session, settings, raw, pending, current, matches, note,
    blocked: raw !== null,
    problem: raw !== null && !pending ? receiptProblem(raw) : null,
    message: issue?.session === session && issue.signature === pending?.signature ? issue.message : null,
    settled: raw === null && settled?.session === session ? settled : null,
    active: () => current() && rawReceipt(key) === null,
    save(entry: Receipt) {
      if (!current()) throw new SigningNetworkError("session", settings.network);
      saveReceipt(key, entry);
      setSettled(null);
    },
    settle(entry: Receipt, confirmed: boolean) {
      if (!matches(entry)) return false;
      if (!clearReceipt(key, entry)) {
        note(entry, new ReceiptError("Couldn’t clear the saved receipt. Check site storage and retry."));
        return false;
      }
      setSettled({ session, entry, confirmed });
      return true;
    },
    lock: <T,>(run: () => Promise<T>, expected?: Receipt) => withReceiptLock(key, async () => {
      if (!current()) throw new SigningNetworkError("session", settings.network);
      return run();
    }, expected),
    dismiss: () => setSettled(null),
  };
}

export function ProposalNotice({ multisig, receipt, source, onConfirmed }: {
  multisig: string;
  receipt: ReturnType<typeof useReceipt>;
  source: ReceiptSource | null;
  onConfirmed?: () => void;
}) {
  const { pending, settled } = receipt;
  const entry = pending ?? settled?.entry;
  const [checking, setChecking] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setChecking(false);
    return () => { abort.current?.abort(); abort.current = null; };
  }, [receipt.session, receipt.raw, source]);
  if (receipt.problem) return <p role="alert" className="os-card os-t-body" style={{ padding: "var(--spacing-4)" }}>{receipt.problem}</p>;
  if (!entry) return null;
  const check = async () => {
    if (!source || !pending || abort.current) return;
    const run = new AbortController();
    abort.current = run;
    setChecking(true);
    try {
      await receipt.lock(async () => {
        const result = await checkReceipt(source, pending, {
          settings: receipt.settings, signal: run.signal, current: () => receipt.matches(pending),
        });
        if (run.signal.aborted) return;
        if (result === "confirmed" || result === "failed" || result === "expired") {
          if (receipt.settle(pending, result === "confirmed") && result === "confirmed") onConfirmed?.();
        } else receipt.note(pending, null);
      }, pending);
    } catch (e) { if (!run.signal.aborted) receipt.note(pending, e); }
    finally {
      if (abort.current === run) { abort.current = null; setChecking(false); }
    }
  };
  const open = () => {
    if (settled?.confirmed && receipt.active()) navigate(`/s/${multisig}/proposals/${entry.index}`);
  };
  const name = entry.venue === "jupiter" ? "Jupiter" : "Phoenix";
  const topic = entry.step === "return" ? "margin return proposal" :
    entry.step === "deposit" ? "collateral deposit" : entry.step === "close" ? "position close" : "short";
  return (
    <section role="status" className="os-card" data-testid="perps-result"
      style={{ padding: "var(--spacing-4)", display: "grid", gap: "var(--spacing-3)", minWidth: 0, overflowWrap: "anywhere" }}>
      <strong className="os-t-heading">{pending ? "Awaiting confirmation" : settled?.confirmed ?
        <><Glyph name="check" /> Proposal #{entry.index} created</> : "Proposal failed or expired"}</strong>
      <span className="os-t-body">{name} {topic}. {pending ?
        (receipt.message ?? "Check the existing signature without signing again.") :
        settled?.confirmed ? "Approval and execution are separate steps." : "Review the latest state before trying again."}</span>
      {entry.step === "return" && <span className="os-t-caption">
        This signature only covers proposal creation. After execution, check the vault’s USDC balance and Phoenix margin before trying again.
      </span>}
      <details className="os-t-caption"><summary>Transaction signature</summary><span>{entry.signature}</span></details>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--spacing-2)" }}>
        {pending && <Button disabled={!source || checking} loading={checking} onClick={() => void check()}>Check status</Button>}
        {settled?.confirmed && <Button tone="primary" onClick={open}>Review proposal #{entry.index}</Button>}
        {!pending && <Button onClick={receipt.dismiss}>Dismiss</Button>}
      </div>
    </section>
  );
}
