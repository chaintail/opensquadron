import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { useSettings, type Network } from "../../app/index.ts";
import { makePaymentRequest } from "../../app/paymentRequest.ts";
import { VERIFIED_TOKENS, VERIFIED_USDC_MINT, VERIFIED_USDT_MINT, type VerifiedToken } from "../../data/live/tokens.ts";
import { Qr } from "./Qr.tsx";
// Overview can mount Receive before Assets has ever been visited.
import "./assets.css";
import { Segmented } from "./Segmented.tsx";
import { addressGroups, validVaults } from "./model.ts";
import type { VaultOption } from "./model.ts";

/** A route change can remove an open kit dialog before its usual close animation. */
export function useDialogCleanup(open: boolean) {
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = document.activeElement;
    return () => queueMicrotask(() => {
      if (document.querySelector("dialog[open]")) return;
      if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body) {
        trigger.focus({ preventScroll: true });
      }
    });
  }, [open]);
}

/** Group the base58 text visually. A text selection still copies the canonical, unspaced key. */
export function AddressText({ vault, inline = false }: { vault: VaultOption; inline?: boolean }) {
  return (
    <p className={inline ? "s06-inline-rx__addr os-t-mono-small" : "s06-address os-t-mono"}
      data-testid={inline ? "s06-inline-address" : "s06-receive-address"}
      onCopy={(event) => {
        event.clipboardData.setData("text/plain", vault.address);
        event.preventDefault();
      }}>
      {addressGroups(vault.address).map((group, i) => (
        <span key={i} className="s06-address__group">{group}</span>
      ))}
    </p>
  );
}

/** Mount by address so a late write can never confirm a different vault. */
export function AddressActions({ vault, inline = false }: { vault: VaultOption; inline?: boolean }) {
  return <CopyActions value={vault.address} inline={inline} />;
}

function CopyActions({ value, inline = false, request = false }: { value: string; inline?: boolean; request?: boolean }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const fallback = useRef<HTMLInputElement>(null);
  const canShare = !inline && typeof navigator !== "undefined" && typeof navigator.share === "function";
  const id = request ? "s06-request" : inline ? "s06-inline" : "s06-receive";
  useEffect(() => {
    if (state === "manual") {
      fallback.current?.focus();
      fallback.current?.select();
    }
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  async function copy() {
    setState("copying");
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("manual");
    }
  }

  async function share() {
    try {
      await navigator.share({ text: value });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) setState("manual");
    }
  }

  return (
    <>
      <div className="s06-receive__actions">
        <Button tone={inline ? "secondary" : "primary"} small={inline} glyph={state === "copied" ? "check" : "copy"}
          onClick={() => void copy()} disabled={state === "copying"} testId={`${id}-copy`} aria-live="polite">
          {state === "copied" ? "Copied" : state === "copying" ? "Copying…" : request ? "Copy request" : "Copy address"}
        </Button>
        {canShare ? <Button tone="secondary" onClick={() => void share()} testId={request ? "s06-request-share" : "s06-receive-share"}>Share</Button> : null}
      </div>
      {state === "manual" ? (
        <label className="s06-manual os-t-caption">
          {request ? "Copy the full request manually." : "Copy the full address manually."}
          <input className="os-t-mono-small" ref={fallback} data-testid={`${id}-manual`} value={value} readOnly onFocus={(e) => e.currentTarget.select()} />
        </label>
      ) : null}
    </>
  );
}

export function ReceiveSheet({ open, onClose, vaults, initial }: {
  open: boolean; onClose: () => void; vaults: readonly VaultOption[]; initial: number | null;
}) {
  const { settings } = useSettings();
  const [index, setIndex] = useState(initial);
  useDialogCleanup(open);
  useLayoutEffect(() => {
    if (open) setIndex(initial);
  }, [open, initial]);

  const valid = validVaults(vaults);
  const vault = valid ? vaults.find((v) => v.index === index) : undefined;
  const network = settings.network;
  return (
    <Sheet open={open} onClose={onClose} label="Receive" title="Receive"
      heading={vault ? `${vault.label} address` : "Choose a vault"} testId="s06-receive-sheet">
      <div className="s06-receive">
        {valid && vaults.length > 0 && (vaults.length > 1 || !vault) ? (
          <Segmented label="Vault" testId="s06-receive-vault"
            segments={vaults.map((v) => ({ value: String(v.index), label: v.label }))}
            value={vault ? String(vault.index) : ""}
            onChange={(v) => setIndex(Number(v))} />
        ) : null}
        {vault ? (
          <ReceiveContent key={[open, network, vault.address].join("-")} vault={vault} network={network} />
        ) : !valid || index !== null || vaults.length === 0 ? (
          <p role="alert" className="os-t-body">This vault address is unavailable.</p>
        ) : null}
      </div>
    </Sheet>
  );
}

const REQUEST_ASSETS = ["SOL", VERIFIED_USDC_MINT, VERIFIED_USDT_MINT]
  .map(mint => VERIFIED_TOKENS.get(mint))
  .filter((asset): asset is VerifiedToken => asset !== undefined);
const REQUEST_CHOICES = REQUEST_ASSETS.map(asset => ({ label: asset.symbol, value: asset.mint }));

/** The parent remounts this entire flow for a different vault, network or opening. */
function ReceiveContent({ vault, network }: { vault: VaultOption; network: Network }) {
  const [step, setStep] = useState<"address" | "amount" | "request">("address");
  const [mint, setMint] = useState("SOL");
  const [amount, setAmount] = useState("");
  const [pasteError, setPasteError] = useState(false);
  const entry = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const previous = useRef(step);
  const errorId = useId();
  useLayoutEffect(() => {
    if (previous.current === step) return;
    previous.current = step;
    if (step === "amount") entry.current?.focus();
    else if (step === "request") heading.current?.focus();
    else trigger.current?.focus();
  }, [step]);

  if (network !== "mainnet-beta" || step === "address") return (
    <>
      <Qr text={vault.address} label={`${vault.label} address`} testId="s06-receive-qr" />
      <AddressText vault={vault} />
      <p className="s06-receive__note os-t-caption os-muted">
        <strong>{network === "devnet" ? "Solana Devnet" : "Solana Mainnet"}</strong>{" "}
        {network === "devnet" ? "Use test assets only." : "Send only Solana assets to this address."}
      </p>
      <AddressActions vault={vault} />
      {network === "mainnet-beta" && (
        <button type="button" className="s06-request-link os-t-label" data-testid="s06-request-start" ref={trigger}
          onClick={() => setStep("amount")}>Request an amount</button>
      )}
    </>
  );

  const asset = REQUEST_ASSETS.find(a => a.mint === mint);
  if (!asset) return <p role="alert">This asset is unavailable. Reopen Receive and choose a different asset.</p>;
  const terms = makePaymentRequest({ network, recipient: vault.address, mint, amount, decimals: asset.decimals });
  const error = pasteError ? "Paste one amount on a single line." : amount && !terms.ok ? terms.error : null;
  const token = mint !== "SOL" && (
    <details className="s06-request-token os-t-caption">
      <summary>Check {asset.symbol} mint</summary>
      <p className="os-t-mono-small">{mint}</p>
    </details>
  );
  const back = (
    <button type="button" className="s06-request-link os-t-label" data-testid="s06-request-back"
      onClick={() => { setMint("SOL"); setAmount(""); setPasteError(false); setStep("address"); }}>
      Back to address
    </button>
  );
  if (step === "request" && terms.ok && !error) return (
    <>
      <h2 className="s06-request-title os-t-heading" ref={heading} tabIndex={-1} data-testid="s06-request-total">
        Request {amount} {asset.symbol}
      </h2>
      <Qr text={terms.value} label={`Request ${amount} ${asset.symbol} for ${vault.label}`} testId="s06-request-qr" request />
      <AddressText vault={vault} />
      <p className="s06-receive__note os-t-caption os-muted">
        <strong>Solana Mainnet</strong> · Scan with a Solana Pay wallet. Check the vault for the deposit.
      </p>
      {token}
      <CopyActions key={terms.value} value={terms.value} request />
      <div className="s06-receive__actions">
        <button type="button" className="s06-request-link os-t-label" data-testid="s06-request-edit"
          onClick={() => setStep("amount")}>Edit amount</button>
        {back}
      </div>
    </>
  );
  return (
    <>
      <div className="s06-request-intro">
        <h2 className="os-t-heading">Request a payment</h2>
        <p className="os-t-body-small os-muted">Choose an amount for a Solana Pay QR code on Mainnet.</p>
      </div>
      <Segmented label="Requested asset" segments={REQUEST_CHOICES} value={asset.mint} testId="s06-request-asset"
        onChange={(choice) => {
          if (choice === mint) return;
          setMint(choice);
          setAmount("");
          setPasteError(false);
        }} />
      <div className="s06-request-input">
        <label className="os-t-label">
          Amount in {asset.symbol}
          <input ref={entry} className="os-t-title" data-testid="s06-request-amount" value={amount} inputMode="decimal"
            autoComplete="off" spellCheck={false} placeholder="0" aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && terms.ok && !error) {
                e.preventDefault();
                setStep("request");
              }
            }}
            onChange={e => { setAmount(e.target.value); setPasteError(false); }}
            onPaste={e => {
              const value = e.clipboardData.getData("text");
              if (/[\r\n\t]/.test(value)) {
                e.preventDefault();
                setAmount("");
                setPasteError(true);
              }
            }} />
        </label>
        {error && <p className="os-t-caption" role="alert" id={errorId}>{error}</p>}
      </div>
      {token}
      <AddressText vault={vault} />
      <Button tone="primary" disabled={!terms.ok || !!error} onClick={() => setStep("request")} testId="s06-request-show">
        Show payment request
      </Button>
      {back}
    </>
  );
}
