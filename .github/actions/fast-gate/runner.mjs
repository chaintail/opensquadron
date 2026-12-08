// Public repository: jobs run on GitHub-hosted runners only. A self-hosted runner would let a fork
// pull request execute code on the maintainers' own machines, so self-hosted labels are refused.
export const DEFAULT_RUNNER = 'ubuntu-latest';
export const RUNNER_VAR_NAME = 'CI_RUNNER';

function refuseSelfHosted(labels) {
  for (const label of [labels].flat()) {
    if (/^self-hosted$/i.test(label) || /^opensquadron-/i.test(label)) {
      throw new Error(`${RUNNER_VAR_NAME} names a self-hosted runner label (${label}); this public repository uses GitHub-hosted runners only`);
    }
  }
  return labels;
}

/**
 * Parse a runner configuration string (from vars.CI_RUNNER) into a GitHub Actions
 * runs-on value: either a single label string or a non-empty array of label strings.
 * Defaults to the GitHub-hosted DEFAULT_RUNNER; self-hosted labels are refused.
 */
export function resolveRunner(raw, fallback = DEFAULT_RUNNER) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`invalid ${RUNNER_VAR_NAME} JSON array: ${error.message}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`${RUNNER_VAR_NAME} JSON array must contain at least one runner label`);
    }
    const labels = parsed.map((item) => {
      if (typeof item !== 'string' || !item.trim() || /[\r\n]/.test(item)) {
        throw new Error(`${RUNNER_VAR_NAME} JSON array entries must be single-line non-empty strings`);
      }
      return item.trim();
    });
    return refuseSelfHosted(labels);
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(`${RUNNER_VAR_NAME} label must not contain newlines`);
  }
  return refuseSelfHosted(trimmed);
}

export function formatRunnerJson(raw, fallback = DEFAULT_RUNNER) {
  return JSON.stringify(resolveRunner(raw, fallback));
}
