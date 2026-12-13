import { useRef, useState } from "react";
import { Button, IconButton, Sheet } from "@opensquadron/ui-web";
import { QrCode } from "../connect/bridge/ui.tsx";

type Result = "copied" | "manual" | "unavailable" | "";

/** This sheet is keyed by the public URL. Never reuse a copied indicator across proposals. */
export function ShareProposal({ link, index }: { link: string; index: string }) {
  const [session, setSession] = useState({ open: false, turn: 0 });
  return <>
    <IconButton label="Share proposal" title="Share proposal" glyph="share" aria-haspopup="dialog"
      data-testid="s10-share" onClick={() => setSession({ open: true, turn: session.turn + 1 })} />
    <Sheet open={session.open} onClose={() => setSession({ ...session, open: false })}
      label="Share proposal" title="Share proposal" testId="s10-share-sheet">
      {session.turn > 0 && <ShareContent link={link} index={index} key={session.turn} />}
    </Sheet>
  </>;
}

function ShareContent({ link, index }: { link: string; index: string }) {
  const [result, setResult] = useState<Result>("");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLElement>(null);
  const native = typeof navigator.share === "function";
  const title = "Proposal #" + index;
  async function copy() {
    if (busy) return;
    setBusy(true);
    try {
      await navigator.clipboard.writeText(link);
      setResult("copied");
    } catch {
      if (field.current?.closest("dialog[open]:not(.is-closing)")) {
        const range = document.createRange();
        range.selectNodeContents(field.current);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setResult("manual");
    } finally { setBusy(false); }
  }
  async function share() {
    if (busy) return;
    setBusy(true);
    setResult("");
    try {
      await navigator.share({ title, url: link });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setResult("unavailable");
    } finally { setBusy(false); }
  }
  return (
    <div className="pd-share">
      <div className="pd-share__intro">
        <h2 className="os-t-heading">{title}</h2>
        <p className="os-t-body-small">Scan to review this proposal on Solana Mainnet. Opening the link doesn’t sign anything.</p>
      </div>
      <QrCode value={link} label={"Review " + title + " on another device"} testId="s10-share-qr" />
      <div className="pd-share__target">
        <code className="os-t-mono-small" ref={field} data-testid="s10-share-url">{link}</code>
        <p className="os-t-caption">Anyone with this link can see the squadron address and public proposal details.</p>
      </div>
      <div className="pd-share__actions">
        <Button tone="primary" disabled={busy} glyph={result === "copied" ? "check" : "copy"} onClick={() => void copy()}>
          {result === "copied" ? "Copied" : "Copy link"}
        </Button>
        {native && <Button glyph="share" disabled={busy} onClick={() => void share()}>Share</Button>}
      </div>
      <span role="status" className="os-t-body-small">
        {result === "manual" ? "Copy the selected link using your device’s copy command." :
          result === "unavailable" ? "Sharing is unavailable. Copy the link instead." :
          result === "copied" ? "Link copied." : ""}
      </span>
    </div>
  );
}
