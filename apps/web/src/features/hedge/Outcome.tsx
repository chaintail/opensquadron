import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { navigate } from "../../app/index.ts";
import {
  CHANGED_RECEIPT, checkReceipt, clearReceipt, parseReceipt, rawReceipt, receiptKey, saveReceipt,
  withReceiptLock, type Receipt, type ReceiptSource,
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
  const key = receiptKey(multisig, setup);
  const raw = useSyncExternalStore(subscribe, () => rawReceipt(key), () => null);
  const pending = parseReceipt(raw);
  const [settled, setSettled] = useState<{ key: string; entry: Receipt; confirmed: boolean } | null>(null);
  return {
    key, pending,
    settled: !pending && settled?.key === key ? settled : null,
    active: () => !parseReceipt(rawReceipt(key)),
    save(entry: Receipt) { saveReceipt(key, entry); setSettled(null); },
    settle(entry: Receipt, confirmed: boolean) {
      clearReceipt(key, entry.signature);
      setSettled({ key, entry, confirmed });
    },
    lock: <T,>(run: () => Promise<T>) => withReceiptLock(key, run),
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
  const [slow, setSlow] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => {
    setChecking(false);
    setSlow(false);
    return () => { abort.current?.abort(); abort.current = null; };
  }, [receipt.key, pending?.signature, source]);
  if (!entry) return null;
  const check = async () => {
    if (!source || !pending || abort.current) return;
    const run = new AbortController();
    abort.current = run;
    setChecking(true);
    try {
      const result = await checkReceipt(source, pending, run.signal);
      if (run.signal.aborted) return;
      if (result === "confirmed" || result === "failed" || result === "expired") {
        receipt.settle(pending, result === "confirmed");
        if (result === "confirmed") onConfirmed?.();
      } else setSlow(true);
    } catch { if (!run.signal.aborted) setSlow(true); }
    finally {
      if (abort.current === run) { abort.current = null; setChecking(false); }
    }
  };
  const open = () => navigate(`/s/${multisig}/proposals/${entry.index}`);
  const name = entry.venue === "jupiter" ? "Jupiter" : "Phoenix";
  const topic = entry.step === "deposit" ? "collateral deposit" : entry.step === "close" ? "position close" : "short";
  return (
    <section role="status" className="os-card" data-testid="perps-result"
      style={{ padding: "var(--spacing-4)", display: "grid", gap: "var(--spacing-3)", minWidth: 0, overflowWrap: "anywhere" }}>
      <strong className="os-t-heading">{pending ? "Awaiting confirmation" : settled?.confirmed ?
        <><Glyph name="check" /> Proposal #{entry.index} created</> : "Proposal failed or expired"}</strong>
      <span className="os-t-body">{name} {topic}. {pending ?
        (slow ? "Confirmation is still unavailable. Check again before creating another proposal." :
          "Check the existing signature without signing again.") :
        settled?.confirmed ? "Approval and execution are separate steps." : "Review the latest state before trying again."}</span>
      <details className="os-t-caption"><summary>Transaction signature</summary><span>{entry.signature}</span></details>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--spacing-2)" }}>
        {pending && <Button disabled={!source || checking} loading={checking} onClick={() => void check()}>Check status</Button>}
        {(pending || settled?.confirmed) && <Button tone={pending ? "quiet" : "primary"} onClick={open}>Review proposal #{entry.index}</Button>}
        {!pending && <Button onClick={receipt.dismiss}>Dismiss</Button>}
      </div>
    </section>
  );
}
