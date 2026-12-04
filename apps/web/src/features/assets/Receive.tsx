import { useEffect, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { Qr } from "./Qr.tsx";
import { Segmented } from "./Segmented.tsx";
import { addressGroups } from "./model.ts";
import type { VaultOption } from "./model.ts";

/** The receive sheet: vault name, code, the whole address in groups of four, copy, share. */
export function ReceiveSheet({ open, onClose, vaults, initial }: { open: boolean; onClose: () => void; vaults: readonly VaultOption[]; initial: number }) {
  const [index, setIndex] = useState(initial);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) setIndex(initial);
  }, [open, initial]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);

  const vault = vaults.find((v) => v.index === index) ?? vaults[0];
  if (!vault) return null;
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  const copy = () => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard) return;
    clipboard.writeText(vault.address).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  const share = () => {
    navigator.share({ text: vault.address }).catch(() => undefined);
  };

  return (
    <Sheet open={open} onClose={onClose} label="Receive" title="Receive" heading={`${vault.label} address`} testId="s06-receive-sheet">
      <div className="s06-receive">
        {vaults.length > 1 ? (
          <Segmented
            label="Vault"
            testId="s06-receive-vault"
            segments={vaults.map((v) => ({ value: String(v.index), label: v.label }))}
            value={String(vault.index)}
            onChange={(v) => setIndex(Number(v))}
          />
        ) : null}
        <Qr text={vault.address} label={`${vault.label} address`} testId="s06-receive-qr" />
        <p className="s06-address os-t-mono" data-testid="s06-receive-address">
          {addressGroups(vault.address).map((g, i) => (
            <span key={i} className="s06-address__group">
              {g}
            </span>
          ))}
        </p>
        <div className="s06-receive__actions">
          <Button tone="primary" glyph={copied ? "check" : "copy"} onClick={copy} testId="s06-receive-copy" aria-live="polite">
            {copied ? "Copied" : "Copy address"}
          </Button>
          {canShare ? (
            <Button tone="secondary" onClick={share} testId="s06-receive-share">
              Share
            </Button>
          ) : null}
        </div>
        <p className="s06-receive__note os-t-caption os-muted">Send only Solana assets to this address.</p>
      </div>
    </Sheet>
  );
}
