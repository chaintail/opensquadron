/**
 * Buttons (Onyx `.btn`, `.ibtn`). Labels start with the verb ("Approve 12,500 USDC") and never
 * carry an arrow glyph. Press: scale `motion.pressScale` (0.96) on press-down over `motion.pressMs`;
 * icon buttons `motion.pressScaleIcon` (0.94) with the pressed tint. Disabled buttons do not scale.
 *
 * Tones: `primary` on the accent (hover `you.strong`), `secondary` on `surface.inset`, `line` a
 * `line.strong` ring, `quiet` accent words, `danger` outlined in the stop hue, `pass` on the
 * cleared fill. `loading` swaps the glyph for the darts loader and blocks a second press.
 */
import { createElement as h, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { Glyph, type GlyphName } from "./glyph.ts";
import { Loader } from "./brand.ts";

export type ButtonTone = "primary" | "secondary" | "line" | "quiet" | "danger" | "pass";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  tone?: ButtonTone;
  small?: boolean;
  wide?: boolean;
  glyph?: GlyphName;
  /** The action is running: the loader replaces the glyph and the button takes no second press. */
  loading?: boolean;
  children?: ReactNode;
  testId?: string;
}

export function Button({ tone = "secondary", small, wide, glyph, loading, className, children, type = "button", testId, onClick, ...rest }: ButtonProps): ReactElement {
  const cls = ["os-btn", `os-btn--${tone}`, small && "os-btn--small", wide && "os-btn--wide", loading && "is-loading", className].filter(Boolean).join(" ");
  return h(
    "button",
    { ...rest, type, className: cls, "data-testid": testId, "aria-busy": loading || undefined, onClick: loading ? undefined : onClick },
    loading ? h(Loader) : glyph ? h(Glyph, { name: glyph }) : null,
    children,
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  glyph: GlyphName;
  /** Names the action: "Close", "Copy key". */
  label: string;
}

export function IconButton({ glyph, label, className, type = "button", ...rest }: IconButtonProps): ReactElement {
  return h("button", { ...rest, type, className: className ? `os-iconbtn ${className}` : "os-iconbtn", "aria-label": label }, h(Glyph, { name: glyph }));
}
