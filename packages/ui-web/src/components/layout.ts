/**
 * Layout widths with two role names (the question the Cut 1 spec left open):
 *
 * - `layout.readingMax`, 560 px: the centred dialog from 900 px (every `Sheet`, the S11 sign sheet)
 *   and the reading column. Onyx's token set has no separate `layout.dialogWidth`; the profile
 *   (DESIGN-PROFILE "Sheets become dialogs at most `layout.readingMax`") names this role for it.
 * - `layout.detailMax`, 780 px: the maximum width of a detail column (S10, the S11 page), the
 *   reference entry's `.qdetail .dwrap`.
 *
 * Both are read through their CSS variables with the entry's value as the fallback (roles.ts).
 */
import { createElement as h, type ReactElement, type ReactNode } from "react";

/** A detail column: full width on phones, at most `layout.detailMax` and centred on desktop. */
export function DetailColumn({ children, className, testId }: { children?: ReactNode; className?: string; testId?: string }): ReactElement {
  return h("div", { className: className ? `os-detail ${className}` : "os-detail", "data-testid": testId }, children);
}
