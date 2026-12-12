import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { useSettings } from "../../app/index.ts";
import { Qr } from "./Qr.tsx";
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
  const [state, setState] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  const fallback = useRef<HTMLInputElement>(null);
  const canShare = !inline && typeof navigator !== "undefined" && typeof navigator.share === "function";
  const id = inline ? "s06-inline" : "s06-receive";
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
      await navigator.clipboard.writeText(vault.address);
      setState("copied");
    } catch {
      setState("manual");
    }
  }

  async function share() {
    try {
      await navigator.share({ text: vault.address });
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) setState("manual");
    }
  }

  return (
    <>
      <div className="s06-receive__actions">
        <Button tone={inline ? "secondary" : "primary"} small={inline} glyph={state === "copied" ? "check" : "copy"}
          onClick={() => void copy()} disabled={state === "copying"} testId={`${id}-copy`} aria-live="polite">
          {state === "copied" ? "Copied" : state === "copying" ? "Copying…" : "Copy address"}
        </Button>
        {canShare ? <Button tone="secondary" onClick={() => void share()} testId="s06-receive-share">Share</Button> : null}
      </div>
      {state === "manual" ? (
        <label className="s06-manual os-t-caption">
          Copy the full address manually.
          <input className="os-t-mono-small" ref={fallback} data-testid={`${id}-manual`} value={vault.address} readOnly onFocus={(e) => e.currentTarget.select()} />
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
  const network = settings.network === "devnet" ? "Solana Devnet" : "Solana Mainnet";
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
          <>
            <Qr text={vault.address} label={`${vault.label} address`} testId="s06-receive-qr" />
            <AddressText vault={vault} />
            <p className="s06-receive__note os-t-caption os-muted">
              <strong>{network}</strong>{" "}{settings.network === "devnet" ? "Use test assets only." : "Send only Solana assets to this address."}
            </p>
            <AddressActions key={`${open}-${settings.network}-${vault.address}`} vault={vault} />
          </>
        ) : !valid || index !== null || vaults.length === 0 ? (
          <p role="alert" className="os-t-body">This vault address is unavailable.</p>
        ) : null}
      </div>
    </Sheet>
  );
}
