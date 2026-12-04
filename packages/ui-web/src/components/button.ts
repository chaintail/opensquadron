/**
 * Buttons. Labels start with the verb ("Approve 12,500 USDC"). Press: scale 0.96 in the first frame
 * over `motion.fastMs`; disabled buttons do not scale. Small buttons keep a 44 px hit area.
 */
import { createElement as h, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { Glyph, type GlyphName } from "./glyph.ts";

export type ButtonTone = "primary" | "secondary" | "danger" | "pass";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  tone?: ButtonTone;
  small?: boolean;
  wide?: boolean;
  glyph?: GlyphName;
  children?: ReactNode;
  testId?: string;
}

export function Button({ tone = "secondary", small, wide, glyph, className, children, type = "button", testId, ...rest }: ButtonProps): ReactElement {
  const cls = ["os-btn", `os-btn--${tone}`, small && "os-btn--small", wide && "os-btn--wide", className].filter(Boolean).join(" ");
  return h("button", { ...rest, type, className: cls, "data-testid": testId }, glyph ? h(Glyph, { name: glyph }) : null, children);
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  glyph: GlyphName;
  /** Names the action: "Close", "Copy key". */
  label: string;
}

export function IconButton({ glyph, label, className, type = "button", ...rest }: IconButtonProps): ReactElement {
  return h("button", { ...rest, type, className: className ? `os-iconbtn ${className}` : "os-iconbtn", "aria-label": label }, h(Glyph, { name: glyph }));
}
