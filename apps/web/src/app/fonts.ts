/**
 * The faces of the look: OS Sans (words and figures), OS Mono (anything a machine can verify) and
 * Archivo (the word mark only), declared in @opensquadron/ui-tokens/tokens.css (`font.face`) with
 * `font-display: block` and loaded from the app's own origin; no request leaves it.
 *
 * No layout shift: the entry starts both downloads before the app's code loads and renders the
 * first frame once they are ready, so text is laid out in the real faces from the start. The wait
 * is capped at the browsers' block period (FONT_WAIT_MS); past it the app renders and the faces
 * arrive like any other `block` face.
 */
import { tokens } from "@opensquadron/ui-tokens";

export const FONT_WAIT_MS = 3000;

/**
 * The CSS font shorthand that loads each file: one per weight file of a family (OS Sans ships a
 * file per weight), one for a variable file (its first weight fetches the whole range).
 */
export const FONT_LOADS: readonly string[] = Object.values(tokens.font.face).flatMap((f) =>
  Object.keys(f.files).map((weight) => `${weight.split(/[\s-]/)[0]} 1em "${f.name}"`),
);

/** Starts loading every face now. Resolves when all are ready or after FONT_WAIT_MS. */
export function loadFonts(): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts) return Promise.resolve();
  const loads = Promise.all(FONT_LOADS.map((f) => fonts.load(f))).then(() => undefined, () => undefined);
  const cap = new Promise<void>((done) => window.setTimeout(done, FONT_WAIT_MS));
  return Promise.race([loads, cap]);
}
