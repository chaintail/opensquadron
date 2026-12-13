import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { useLocation } from "../../app/router.tsx";
import type { PaymentRequest } from "../../app/paymentRequest.ts";
import { assetIdentity, sendLabel } from "./model.ts";
import type { Holding } from "./model.ts";
import { captureText, checkRequest } from "./request.ts";
import type { Captured, RequestScope } from "./request.ts";

interface Capture {
  row: number;
  revision: object;
  path: string;
  origin: HTMLElement | null;
  data: Captured | { kind: "clipboard" | "camera" };
}

function screenChanged(capture: Capture): boolean {
  const { pathname, search, hash } = window.location;
  return capture.path !== pathname + search + hash || document.hidden;
}

const changed = { kind: "error", message: "This Send screen changed. Reopen Send from Assets and try again." } as const;

/** Each device callback belongs to one opening, one row and one revision of the complete form. */
export function usePaymentInput(revision: object, scope: RequestScope, onAddress: (id: number, address: string) => void) {
  const [session, setSession] = useState<Capture | null>(null);
  const { pathname, search, hash } = useLocation();
  const path = pathname + search + hash;
  const active = session?.revision === revision && session.path === path ? session : null;
  useLayoutEffect(() => {
    if (session && !active) setSession(null);
    if (active?.data.kind === "address") {
      onAddress(active.row, active.data.value);
      setSession(null);
    }
  }, [active, session, onAddress]);
  useEffect(() => {
    if (!active) return;
    const leave = () => setSession(null);
    const hide = () => { if (document.hidden) leave(); };
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hide);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [active]);

  function start(row: number, data: Capture["data"]) {
    const origin = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const next = { row, revision, path, origin, data };
    if (screenChanged(next)) next.data = changed;
    setSession(next);
    return next;
  }
  function finish(capture: Capture, data: Captured) {
    const delivered = screenChanged(capture) ? changed : data;
    setSession(current => current === capture ? { ...capture, data: delivered } : current);
  }
  async function paste(row: number) {
    const capture = start(row, { kind: "clipboard" });
    if (capture.data.kind !== "clipboard") return;
    try {
      finish(capture, captureText(await navigator.clipboard.readText()));
    } catch {
      finish(capture, { kind: "error", message: "Clipboard unavailable. Paste the address or Solana Pay request into Recipient." });
    }
  }
  const found = useCallback((text: string) => {
    if (active?.data.kind === "camera") finish(active, captureText(text));
  }, [active]);

  function cancel() {
    setSession(null);
    const origin = active?.origin;
    if (origin) requestAnimationFrame(() => {
      if (origin.isConnected && document.activeElement === document.body) origin.focus();
    });
  }
  const value = active?.data.kind === "request" ? checkRequest(active.data.terms, scope) : active?.data;
  return {
    row: active?.row, value, paste, found, cancel,
    consume: () => {
      if (!active || value?.kind !== "request") return false;
      if (screenChanged(active)) {
        setSession({ ...active, data: changed });
        return false;
      }
      setSession(null);
      return true;
    },
    read: (row: number, text: string) => start(row, captureText(text)),
    scan: (row: number) => start(row, { kind: "camera" }),
  };
}

export function PaymentConfirmation({ terms, holding, vault, replace, hasMemo, cancel, copy }: {
  terms: PaymentRequest;
  holding: Holding;
  vault: string;
  replace: boolean;
  hasMemo: boolean;
  cancel: () => void;
  copy: () => void;
}) {
  const { asset, balance } = holding;
  const symbol = sendLabel(asset);
  return (
    <Sheet open onClose={cancel} label="Solana Pay request" title="Solana Pay request" testId="s07-request">
      <div className="s07-request">
        <div className="s07-draft-value">
          <span className="os-t-caption">From {vault} · Mainnet</span>
          <strong data-testid="s07-request-amount" data-numeric="">{terms.amount ? `${terms.amount} ${symbol}` : `Choose an amount in ${symbol}`}</strong>
        </div>
        <dl className="s07-draft-terms">
          <div>
            <dt className="os-t-caption">Recipient address</dt>
            <dd dir="ltr" className="os-t-mono" data-testid="s07-request-owner">{terms.recipient}</dd>
          </div>
          {asset.mint !== "SOL" && <>
            <div>
              <dt className="os-t-caption">{symbol} mint · {assetIdentity(asset)}</dt>
              <dd dir="ltr" className="os-t-mono" data-testid="s07-request-mint">{asset.mint}</dd>
            </div>
            <div>
              <dt className="os-t-caption">Send from the associated account</dt>
              <dd dir="ltr" className="os-t-mono" data-testid="s07-request-source">{balance.tokenAccount?.address}</dd>
            </div>
          </>}
        </dl>
        {(terms.label || terms.message) && (
          <section className="s07-note s07-note--review" data-testid="s07-request-note">
            <strong className="os-t-label">Unverified text from the requester</strong>
            {terms.label && <bdi dir="auto">{terms.label}</bdi>}
            {terms.message && <bdi dir="auto">{terms.message}</bdi>}
            <p className="os-t-caption">This text stays out of the draft and memo.</p>
          </section>
        )}
        <p>Check the address independently. Copying fills an editable draft. Creating a proposal doesn’t pay the recipient. Members must approve and execute the transfer.</p>
        {replace && <p className="os-t-label">This replaces the recipient and {terms.amount ? "amount" : "clears the amount"} in your draft.</p>}
        {hasMemo && <p className="os-t-caption">Your existing proposal memo will stay in the draft. Check it before review.</p>}
        <div className="s07-draft-actions">
          <Button onClick={cancel} testId="s07-request-cancel">Cancel</Button>
          <Button tone="primary" onClick={copy} testId="s07-request-copy">{replace ? "Replace in draft" : "Copy to draft"}</Button>
        </div>
      </div>
    </Sheet>
  );
}
