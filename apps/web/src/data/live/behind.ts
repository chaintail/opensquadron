/**
 * Bounded automatic re-check scheduler for reads blocked by a lagging RPC endpoint.
 * Pure and timer-driven (mirrors `watchExecuteCheck`), so unit tests exercise it offline.
 */

export const BEHIND_RECHECK_DELAYS_MS: readonly number[] = Object.freeze([2_000, 3_000, 5_000, 8_000, 12_000]);
export const BEHIND_SLOW_RECHECK_MS = 15_000;

export function behindRecheckDelayMs(
  attempt: number,
  delaysMs: readonly number[] = BEHIND_RECHECK_DELAYS_MS,
  slowDelayMs = BEHIND_SLOW_RECHECK_MS,
): number {
  return delaysMs[attempt] ?? slowDelayMs;
}

export interface BehindRecheckPage {
  hidden(): boolean;
  listen(wake: () => void): () => void;
}

export interface BehindRecheckOptions {
  delaysMs?: readonly number[];
  slowDelayMs?: number;
}

/**
 * Schedules automatic re-checks while an endpoint is behind. Never fires synchronously (the first
 * failed read just completed), runs at most one re-check in flight, pauses while the page is
 * hidden, wakes immediately when the page becomes visible or online, and cleans up on stop.
 */
export function watchBehindRecheck(
  refetch: () => Promise<unknown> | unknown,
  page: BehindRecheckPage,
  options: BehindRecheckOptions = {},
): () => void {
  const delaysMs = options.delaysMs ?? BEHIND_RECHECK_DELAYS_MS;
  const slowDelayMs = options.slowDelayMs ?? BEHIND_SLOW_RECHECK_MS;
  let alive = true;
  let busy = false;
  let woken = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const schedule = () => {
    if (!alive || page.hidden()) return;
    clear();
    const wait = behindRecheckDelayMs(attempt, delaysMs, slowDelayMs);
    attempt += 1;
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, wait);
  };

  const run = () => {
    if (!alive) return;
    if (busy) {
      woken = true;
      return;
    }
    if (page.hidden()) return;
    clear();
    busy = true;
    Promise.resolve()
      .then(() => refetch())
      .catch(() => undefined)
      .finally(() => {
        busy = false;
        if (!alive) return;
        if (woken) {
          woken = false;
          run();
        } else {
          schedule();
        }
      });
  };

  const unlisten = page.listen(run);
  schedule();

  return () => {
    alive = false;
    clear();
    unlisten();
  };
}
