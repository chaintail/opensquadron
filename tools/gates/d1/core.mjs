// G-D1 pure helpers: turn per-method measurements into the order and limits that
// packages/squads/src/discover/gate.ts reads from proof/gates/d1.json.

export function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/** True when a run returned every expected multisig and ended without an error. */
export function runComplete(run, expected) {
  return run.error === null && expected.every(m => run.found.includes(m));
}

/**
 * Summarise the repeated runs of one method on one endpoint.
 * outcome: 'works' (every run returned all expected multisigs), 'partial' (some runs or some
 * multisigs), 'error' (no run returned any multisig; the errors are kept).
 */
export function summarise(runs, expected) {
  const complete = runs.filter(r => runComplete(r, expected));
  const foundAny = runs.filter(r => r.found.length > 0);
  const outcome = complete.length === runs.length ? 'works' : foundAny.length > 0 ? 'partial' : 'error';
  return {
    outcome,
    runs: runs.length,
    complete: complete.length,
    medianMs: median(runs.map(r => r.ms)),
    medianMsComplete: median(complete.map(r => r.ms)),
    errors: [...new Set(runs.map(r => r.error).filter(Boolean))],
  };
}

const RANK = { works: 0, partial: 1, error: 2 };

/** Order methods: working before partial before failing, then faster median first, then name. */
export function chooseOrder(summaries) {
  return Object.entries(summaries)
    .sort(([an, a], [bn, b]) => RANK[a.outcome] - RANK[b.outcome]
      || (a.medianMs ?? Infinity) - (b.medianMs ?? Infinity) || an.localeCompare(bn))
    .map(([name]) => name);
}

/** Largest burst that finished without a 429 or a failure; null when no burst ran. */
export function burstCeiling(bursts) {
  const ok = bursts.filter(b => b.limited === 0 && b.failed === 0).map(b => b.size);
  return ok.length ? Math.max(...ok) : null;
}
