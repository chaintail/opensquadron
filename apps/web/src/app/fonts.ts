/**
 * The header, welcome, navigation and Connect screen use these three OS Sans
 * weights. Start them with the shell and leave the other local faces to CSS
 * when a screen actually uses them. The word mark in index.html is an SVG.
 */
import { tokens } from "@opensquadron/ui-tokens";

export const FONT_WAIT_MS = 3000;

const { regular, semibold, bold } = tokens.font.weight;
export const FONT_LOADS = [regular, semibold, bold].map(weight => `${weight} 1em "${tokens.font.face.sans.name}"`);

/** Keep the original upper bound when a font file is slow or unavailable. */
export function loadFonts(): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return Promise.resolve();
  const loads = Promise.all(FONT_LOADS.map((f) => fonts.load(f))).then(() => undefined, () => undefined);
  const cap = new Promise<void>((done) => window.setTimeout(done, FONT_WAIT_MS));
  return Promise.race([loads, cap]);
}
