/** Reads an address from a QR code with the camera, where the browser can detect barcodes. */
import { useEffect, useRef } from "react";
import { Sheet } from "@opensquadron/ui-web";
import { isAddress } from "../../app/address.ts";
import { WORDS, ADDED } from "./words.ts";

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
type DetectorCtor = new (options: { formats: string[] }) => Detector;

export function canScan(): boolean {
  const w = window as unknown as { BarcodeDetector?: DetectorCtor };
  return typeof w.BarcodeDetector === "function" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

/** A payment link ("solana:<address>?...") or a bare address. */
export function addressFromQr(text: string): string | null {
  const t = text.trim();
  const bare = t.startsWith("solana:") ? (t.slice(7).split("?")[0] ?? "") : t;
  return isAddress(bare) ? bare : null;
}

function Camera({ onFound }: { onFound: (address: string) => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    let stop = false;
    let stream: MediaStream | null = null;
    const Ctor = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;
    const detector = new Ctor({ formats: ["qr_code"] });
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        const el = video.current;
        if (!el || stop) return;
        el.srcObject = stream;
        await el.play();
        while (!stop) {
          const found = (await detector.detect(el).catch(() => [])).map((c) => addressFromQr(c.rawValue)).find((a) => a !== null);
          if (found) {
            onFound(found);
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        // Camera refused or missing: the sheet stays empty and closes with its button.
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onFound]);
  return <video ref={video} className="s07-camera" muted playsInline aria-label={WORDS.scan} />;
}

export function Scanner({ open, onClose, onFound }: { open: boolean; onClose: () => void; onFound: (address: string) => void }) {
  return (
    <Sheet open={open} onClose={onClose} label={WORDS.scan} title={WORDS.scan} testId="s07-scanner">
      {open ? <Camera onFound={onFound} /> : null}
      <span className="os-sr">{ADDED.close}</span>
    </Sheet>
  );
}
