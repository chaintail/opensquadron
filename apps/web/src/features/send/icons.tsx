/** Glyphs the kit does not draw yet (change request: add to packages/ui-web). Same stroke role as the kit's. */
import type { ReactElement } from "react";

function Ico({ d }: { d: string }): ReactElement {
  return (
    <svg className="s07-ico" viewBox="0 0 24 24" aria-hidden focusable="false">
      <path d={d} />
    </svg>
  );
}

export const Caret = () => <Ico d="M6 9.5l6 6 6-6" />;
export const PasteIcon = () => <Ico d="M9 4.5h6a1 1 0 0 1 1 1V7H8V5.5a1 1 0 0 1 1-1ZM8 5.6H6.6A1.6 1.6 0 0 0 5 7.2v11.2A1.6 1.6 0 0 0 6.6 20h10.8a1.6 1.6 0 0 0 1.6-1.6V7.2a1.6 1.6 0 0 0-1.6-1.6H16" />;
export const ScanIcon = () => <Ico d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5M4 12h16" />;
