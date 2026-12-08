/**
 * The shell's dialogs (connection, identity) on the kit's Sheet (Onyx `.sheet`): a bottom sheet with
 * the 36 by 4 px grab on phones, a centred dialog from 720 px. It rises over motion.sheetMs, falls
 * over motion.exitMs on motion.ease.exit, and the scrim fades over motion.scrimMs; the grab drags it
 * closed. Built on the native modal dialog: focus is trapped and restored, Escape and a press on the
 * scrim close. The content stays mounted while the sheet falls, and unmounts after.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Sheet } from "@opensquadron/ui-web";

/** motion.exitMs plus a frame: the content outlives the fall. */
function exitMs(): number {
  if (typeof window === "undefined") return 200;
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--motion-exit").trim();
  const m = /^([0-9.]+)ms$/.exec(raw);
  return (m?.[1] ? Number(m[1]) : 180) + 20;
}

export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) {
      setShown(true);
      return;
    }
    const t = setTimeout(() => setShown(false), exitMs());
    return () => clearTimeout(t);
  }, [open]);

  return (
    <Sheet open={open} onClose={onClose} title={title} label={title}>
      {open || shown ? <div className="flex flex-col gap-5">{children}</div> : null}
    </Sheet>
  );
}
