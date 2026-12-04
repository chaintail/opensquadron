/**
 * The two faces of the look, Archivo (words and figures) and Martian Mono (anything a machine can
 * verify), declared once in @opensquadron/ui-tokens/tokens.css with `font-display: block` and
 * loaded from the app's own origin.
 *
 * No layout shift: the entry starts both downloads before the app's code loads and renders the
 * first frame once they are ready, so text is laid out in the real faces from the start. The wait
 * is capped at the browsers' block period (FONT_WAIT_MS); past it the app renders and the faces
 * arrive like any other `block` face.
 */
import { tokens } from "@opensquadron/ui-tokens";

export const FONT_WAIT_MS = 3000;

/** The CSS font shorthand that loads each family; one load fetches the whole variable file. */
export const FONT_LOADS: readonly string[] = Object.values(tokens.font.face).map((f) => `1em "${f.name}"`);

/** Starts loading both faces now. Resolves when both are ready or after FONT_WAIT_MS. */
export function loadFonts(): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return Promise.resolve();
  const loads = Promise.all(FONT_LOADS.map((f) => fonts.load(f))).then(() => undefined, () => undefined);
  const cap = new Promise<void>((done) => window.setTimeout(done, FONT_WAIT_MS));
  return Promise.race([loads, cap]);
}
