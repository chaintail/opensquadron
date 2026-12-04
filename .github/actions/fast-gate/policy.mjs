/**
 * Auto-merge eligibility policy for the merge queue (Decision 25, F-04).
 *
 * Off-loop pull requests targeting main that touch no frozen file merge
 * automatically through the merge queue once the fast gate is green.
 * Contract change requests, loop tasks, integration tasks, fork PRs,
 * drafts and steward-held PRs wait for the steward.
 */

// Cut 1 loop tasks (PLAN.md section 6.14).
export const LOOP_TASKS = new Set([
  'SQ-02',
  'VEN-02',
  'VEN-02b',
  'DEC-03',
  'WEB-06',
  'WEB-07',
  'WEB-09',
  'WEB-14',
  'A-04',
  'A-05',
  'A-09',
  'A-10',
  'A-22',
  'SRV-05',
  'A-14',
]);

// Integration pass tasks (tasks.json).
export const INTEGRATION_TASKS = new Set([
  'WEB-14',
  'WEB-26',
  'WEB-27',
  'A-14',
  'A-24',
  'I-09',
]);

// Labels that always route a PR to the steward instead of auto-merge.
export const BLOCKING_LABELS = new Set([
  'contract-cr',
  'steward-review',
  'hold-merge',
  'do-not-merge',
  'loop-task',
  'integration-task',
]);

/**
 * Frozen path rule matching scripts/guards/policy.mjs.
 */
export function isFrozenFile(path) {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    normalized === 'package-lock.json' ||
    normalized === 'package.json' ||
    normalized.startsWith('packages/contracts/') ||
    normalized.startsWith('packages/vectors/out/') ||
    normalized === 'packages/ui-tokens/tokens.json' ||
    /^(packages\/[^/]+|apps\/(web|server))\/package\.json$/.test(normalized)
  );
}

export function parseTaskIdFromBranch(branch) {
  if (typeof branch !== 'string') return null;
  const match = /^task\/([A-Z]+-[0-9A-Za-z]+)$/.exec(branch.trim());
  return match ? match[1] : null;
}

export function evaluateAutoMerge({
  eventName,
  baseRef,
  headRef,
  headRepoFullName,
  repository,
  draft = false,
  labels = [],
  changedFiles = [],
  paused = false,
}) {
  const taskId = parseTaskIdFromBranch(headRef);
  const frozenFiles = [...new Set(changedFiles.filter(isFrozenFile))].sort();
  const normalizedLabels = labels
    .map((label) => (typeof label === 'string' ? label : label?.name))
    .filter((name) => typeof name === 'string' && name.length > 0);

  if (eventName !== 'pull_request') {
    return {
      eligible: false,
      reason: `event ${eventName || '(unset)'} is not pull_request`,
      taskId,
      frozenFiles,
    };
  }
  if (paused) {
    return {
      eligible: false,
      reason: 'auto-merge is paused via AUTO_MERGE_PAUSED',
      taskId,
      frozenFiles,
    };
  }
  if (draft) {
    return {
      eligible: false,
      reason: 'pull request is a draft',
      taskId,
      frozenFiles,
    };
  }
  if (!repository || !headRepoFullName || headRepoFullName !== repository) {
    return {
      eligible: false,
      reason: 'pull request originates from a fork or unknown repository',
      taskId,
      frozenFiles,
    };
  }
  if (baseRef !== 'main') {
    return {
      eligible: false,
      reason: `target branch ${baseRef || '(unset)'} is not main`,
      taskId,
      frozenFiles,
    };
  }
  if (!taskId) {
    return {
      eligible: false,
      reason: `head branch ${headRef || '(unset)'} does not match task/<id>`,
      taskId,
      frozenFiles,
    };
  }

  const blocking = normalizedLabels
    .filter((label) => BLOCKING_LABELS.has(label.toLowerCase()))
    .sort();
  if (blocking.length > 0) {
    return {
      eligible: false,
      reason: `steward label present: ${blocking.join(', ')}`,
      taskId,
      frozenFiles,
    };
  }

  if (frozenFiles.length > 0) {
    return {
      eligible: false,
      reason: `touches frozen file(s): ${frozenFiles.join(', ')}`,
      taskId,
      frozenFiles,
    };
  }

  if (LOOP_TASKS.has(taskId)) {
    return {
      eligible: false,
      reason: `task ${taskId} is a loop task handled by the steward`,
      taskId,
      frozenFiles,
    };
  }

  if (INTEGRATION_TASKS.has(taskId)) {
    return {
      eligible: false,
      reason: `task ${taskId} is an integration task handled by the steward`,
      taskId,
      frozenFiles,
    };
  }

  return {
    eligible: true,
    reason: `off-loop task ${taskId} touching no frozen files`,
    taskId,
    frozenFiles: [],
  };
}
