/**
 * Scan view: the camera and the browser's QR detector, full screen. Where the browser has no
 * detector the screen hides the scan button instead of opening a view that cannot work.
 */
import { useEffect, useRef, useState } from "react";
import { IconButton } from "@opensquadron/ui-web";

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}
type DetectorCtor = new (options: { formats: string[] }) => Detector;

function detectorCtor(): DetectorCtor | undefined {
  return (globalThis as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
}

/** True when this browser can read a QR code from the camera. */
export function canScan(): boolean {
  return detectorCtor() !== undefined && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

export function ScanView({ hint, closeLabel, onRead, onClose }: { hint: string; closeLabel: string; onRead: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const read = useRef(onRead);
  read.current = onRead;

  useEffect(() => {
    view.current?.querySelector("button")?.focus();
    const Ctor = detectorCtor();
    let detector: Detector;
    try {
      if (!Ctor) throw new Error("No QR support");
      detector = new Ctor({ formats: ["qr_code"] });
    } catch {
      setFailed(true);
      return;
    }
    let stream: MediaStream | undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      const el = video.current;
      if (stopped || !el) return;
      try {
        if (el.readyState >= 2) {
          const found = await detector.detect(el);
          const first = found[0];
          if (first && !stopped) {
            stopped = true;
            read.current(first.rawValue);
            return;
          }
        }
      } catch {
        // A frame the detector cannot read is skipped.
      }
      if (!stopped) timer = setTimeout(() => void loop(), 120);
    };
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then((s) => {
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const el = video.current;
        if (el) {
          el.srcObject = s;
          void el.play().catch(() => {
            if (stopped) return;
            stopped = true;
            s.getTracks().forEach((track) => track.stop());
            setFailed(true);
          });
        }
        void loop();
      })
      .catch(() => { if (!stopped) setFailed(true); });
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") {
        e.preventDefault();
        view.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div ref={view} className="ob-scan" role="dialog" aria-modal="true" aria-label={hint} data-testid="scan-view">
      <div className="ob-scan__bar">
        <span />
        <IconButton glyph="close" label={closeLabel} onClick={onClose} />
      </div>
      <video ref={video} muted playsInline aria-hidden="true" />
      <p className="ob-scan__hint os-t-body" role={failed ? "alert" : undefined}>{failed ? "The camera did not open. Paste the address instead." : hint}</p>
    </div>
  );
}
