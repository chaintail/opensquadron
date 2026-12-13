/** Pass a single complete QR payload to the same static request reader as paste. */
import { useEffect, useRef, useState } from "react";
import { Sheet } from "@opensquadron/ui-web";
import { looksLikePayment } from "../../app/paymentRequest.ts";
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

function Camera({ onFound }: { onFound: (text: string) => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [message, setMessage] = useState("Scan one Solana address or Solana Pay request.");
  useEffect(() => {
    let stop = false;
    let stream: MediaStream | null = null;
    const release = () => {
      stream?.getTracks().forEach(t => t.stop());
      stream = null;
    };
    const Ctor = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;

    void (async () => {
      try {
        // A cancelled mount, including StrictMode's first effect, must never request the camera.
        await Promise.resolve();
        if (stop) return;
        const detector = new Ctor({ formats: ["qr_code"] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        const el = video.current;
        if (!el || stop) { release(); return; }
        el.srcObject = stream;
        await el.play();
        while (!stop) {
          const codes = await detector.detect(el);
          if (stop) return;
          const text = codes.length === 1 ? codes[0]!.rawValue : "";
          if (looksLikePayment(text) || readRecipient(text).kind === "ok") {
            onFound(text);
            return;
          }
          if (codes.length) setMessage("Show one Solana QR code at a time, or paste a Solana address or request.");
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        release();
        if (!stop) setMessage("Camera unavailable. Close the scanner and paste the address or request.");
      }
    })();
    return () => {
      stop = true;
      release();
    };
  }, [onFound]);
  return <><video ref={video} className="s07-camera" muted playsInline aria-label={WORDS.scan} /><p role="status">{message}</p></>;
}

export function Scanner({ onClose, onFound }: { onClose: () => void; onFound: (text: string) => void }) {
  return (
    <Sheet open onClose={onClose} label={WORDS.scan} title={WORDS.scan} testId="s07-scanner">
      <Camera onFound={onFound} />
      <span className="os-sr">{ADDED.close}</span>
    </Sheet>
  );
}
