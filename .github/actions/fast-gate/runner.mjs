// The repository is private: jobs run only on its self-hosted runners, never on GitHub-hosted ones.
export const DEFAULT_RUNNER = ['self-hosted', 'linux', 'x64', 'opensquadron-ci'];
export const RUNNER_VAR_NAME = 'CI_RUNNER';

/**
 * Parse a runner configuration string (from vars.CI_RUNNER) into a GitHub Actions
 * runs-on value: either a single label string or a non-empty array of label strings.
 * Defaults to the self-hosted label array DEFAULT_RUNNER.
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
    return labels;
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(`${RUNNER_VAR_NAME} label must not contain newlines`);
  }
  return trimmed;
}

export function formatRunnerJson(raw, fallback = DEFAULT_RUNNER) {
  return JSON.stringify(resolveRunner(raw, fallback));
}
