/**
 * Skeletons that keep the final layout. Lifted from S20's `Fig`, S19's skeleton mode and S09's
 * stand-in strips: the real component is drawn with stand-in text, and the text is hidden on a
 * `color.surface.inset` well, so every row has its final width and height and nothing moves when
 * data arrives. Still, no shimmer: the page reads as paper while it fills.
 */
import { createElement as h, type ReactElement, type ReactNode } from "react";

export type SkeletonKind = "text" | "line" | "block" | "strip";

export interface SkeletonProps {
  /** Off: the children are drawn as they are, in the same span. */
  loading?: boolean;
  /**
   * `text`: the children, unseen, on a well of their own size (pass stand-in text of the real
   * length: "$000.00"). `line`, `block`, `strip`: a bar one heading line, one control or one strip tall.
   */
  kind?: SkeletonKind;
  children?: ReactNode;
  className?: string;
  testId?: string;
}

export function Skeleton({ loading = true, kind = "text", children, className, testId }: SkeletonProps): ReactElement {
  if (!loading) return h("span", { className, "data-testid": testId }, children);
  const cls = ["os-sk", kind !== "text" && `os-sk--${kind}`, className].filter(Boolean).join(" ");
  return h("span", { className: cls, "data-testid": testId, "aria-hidden": true }, kind === "text" ? children : null);
}

/**
 * Skeleton mode for a whole area of kit parts: strips, tags, chips, keys, money, key-value rows,
 * gauges and venue cards inside it draw their stand-in text as wells. While loading, the stand-in
 * subtree is hidden from assistive technology and inert (it is geometry, not data), and the area
 * announces "Loading" (`status`) instead; the area is marked busy.
 */
export function SkeletonArea({ loading = true, status = "Loading", children, className, testId }: { loading?: boolean; status?: string; children?: ReactNode; className?: string; testId?: string }): ReactElement {
  const cls = [loading && "os-skeleton", className].filter(Boolean).join(" ") || undefined;
  if (!loading) return h("div", { className: cls, "data-testid": testId }, children);
  return h(
    "div",
    { className: cls, "aria-busy": true, "data-testid": testId },
    h("span", { className: "os-sr", role: "status" }, status),
    h("div", { "aria-hidden": true, inert: true }, children),
  );
}
