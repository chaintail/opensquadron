/** Hold-to-confirm arithmetic, the same rules as `packages/ui-web/src/logic.ts` (`holdProgress`, `parseDuration`). */

/** Fill fraction 0..1 after `elapsed` ms of a hold lasting `duration` ms. Linear. */
export function holdProgress(elapsed: number, duration: number): number {
  if (duration <= 0) return 1;
  return Math.min(1, Math.max(0, elapsed / duration));
}

/** Reads "1100ms" or "1.1s" from a CSS custom property value. */
export function parseDuration(css: string, fallback: number): number {
  const t = css.trim();
  const ms = /^([0-9.]+)ms$/.exec(t);
  if (ms?.[1]) return Number(ms[1]);
  const s = /^([0-9.]+)s$/.exec(t);
  if (s?.[1]) return Number(s[1]) * 1000;
  return fallback;
}
