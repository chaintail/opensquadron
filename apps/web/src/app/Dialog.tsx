/**
 * Modal dialog on the native <dialog> element: focus is trapped and restored by the browser,
 * Escape closes, a press on the backdrop closes.
 */
import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";

export function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="os-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {open ? (
        <div className="flex flex-col gap-5 p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id={titleId} className="m-0 text-lg font-semibold leading-tight">
              {title}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="os-press os-target -mr-3 inline-flex items-center justify-center rounded-md text-text-secondary hover:text-text-primary"
              aria-label="Close"
            >
              <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 5l10 10M15 5L5 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}
