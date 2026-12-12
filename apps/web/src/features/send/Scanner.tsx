/** Reads an address from a QR code with the camera, where the browser can detect barcodes. */
import { useEffect, useRef, useState } from "react";
import { Sheet } from "@opensquadron/ui-web";
import { readRecipient } from "./model.ts";
import { WORDS, ADDED } from "./words.ts";

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
type DetectorCtor = new (options: { formats: string[] }) => Detector;

export function canScan(): boolean {
  const w = window as unknown as { BarcodeDetector?: DetectorCtor };
  return typeof w.BarcodeDetector === "function" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

/** Do not silently drop a requested mint, amount, memo or reference from a payment request. */
export function addressFromQr(text: string): string | null {
  const t = text.trim();
  const bare = t.startsWith("solana:") ? t.slice(7) : t;
  return readRecipient(bare).kind === "ok" ? bare : null;
}

function Camera({ onFound }: { onFound: (address: string) => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [message, setMessage] = useState("Scan a Solana wallet or vault address.");
  useEffect(() => {
    let stop = false;
    let stream: MediaStream | null = null;
    const Ctor = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;

    void (async () => {
      try {
        const detector = new Ctor({ formats: ["qr_code"] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        const el = video.current;
        if (!el || stop) { stream.getTracks().forEach(t => t.stop()); return; }
        el.srcObject = stream;
        await el.play();
        while (!stop) {
          const codes = await detector.detect(el);
          if (stop) return;
          const found = codes.length === 1 ? addressFromQr(codes[0]!.rawValue) : null;
          if (codes.length && !found) setMessage("Scan one address without payment details, or paste the wallet address.");
          if (found) {
            onFound(found);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        stream?.getTracks().forEach(t => t.stop());
        if (!stop) setMessage("Camera unavailable. Close the scanner and paste the address.");
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onFound]);
  return <><video ref={video} className="s07-camera" muted playsInline aria-label={WORDS.scan} /><p role="status">{message}</p></>;
}

export function Scanner({ open, onClose, onFound }: { open: boolean; onClose: () => void; onFound: (address: string) => void }) {
  return (
    <Sheet open={open} onClose={onClose} label={WORDS.scan} title={WORDS.scan} testId="s07-scanner">
      {open ? <Camera onFound={onFound} /> : null}
      <span className="os-sr">{ADDED.close}</span>
    </Sheet>
  );
}
