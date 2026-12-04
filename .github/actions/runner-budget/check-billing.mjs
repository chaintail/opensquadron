#!/usr/bin/env node
/**
 * Check repository visibility and GitHub Actions included runner minutes
 * before enabling heavier workflows on a private repository (PLAN.md §3.4, §5.4).
 *
 * The owner never pays for GitHub Actions minutes:
 * - Public repositories get unlimited free GitHub-hosted runner minutes.
 * - Private repositories draw on included minutes only; if low, switch the
 *   repository public or point vars.CI_RUNNER at self-hosted runner labels.
 *
 * Expects BILLING_TOKEN or GITHUB_TOKEN in the environment for live checks.
 * Never embeds credentials. Defaults to --dry-run when no token is provided.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_RECOMMENDED_PRIVATE_MINUTES = 200;

export function readRepoDecision(root) {
  const path = join(root, 'docs/decisions/owner.json');
  if (!existsSync(path)) {
    return {
      repo: 'chaintail/opensquadron',
      visibility: 'public',
      visibilityUntilAnswered: 'private',
      answered: false,
    };
  }
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const entry = (data.decisions ?? []).find((d) => d.key === 'repo');
  const source = entry?.answered ? entry.answer : entry?.default;
  return {
    repo: source?.repo || 'chaintail/opensquadron',
    visibility: source?.visibility || 'public',
    visibilityUntilAnswered: source?.visibilityUntilAnswered || 'private',
    answered: Boolean(entry?.answered),
  };
}

export function evaluateBillingStatus({ visibility, billing, minMinutes = MIN_RECOMMENDED_PRIVATE_MINUTES }) {
  if (visibility === 'public') {
    return {
      hostedMinutesFree: true,
      allowHeavyHostedJobs: true,
      recommendation: 'Public repository: GitHub-hosted runner minutes are free.',
    };
  }

  if (!billing) {
    return {
      hostedMinutesFree: false,
      allowHeavyHostedJobs: false,
      recommendation:
        'Private repository with unread billing balance: keep heavy Android jobs off hosted runners until org included minutes are checked, or set vars.CI_RUNNER to self-hosted runner labels.',
    };
  }

  const used = Number(billing.total_minutes_used ?? 0);
  const included = Number(billing.included_minutes ?? 0);
  const paid = Number(billing.total_paid_minutes_used ?? 0);
  const remaining = Math.max(0, included - used);
  const allowHeavyHostedJobs = paid === 0 && remaining >= minMinutes;

  return {
    hostedMinutesFree: false,
    allowHeavyHostedJobs,
    usedMinutes: used,
    includedMinutes: included,
    paidMinutes: paid,
    remainingMinutes: remaining,
    recommendation: allowHeavyHostedJobs
      ? `Private repository has ${remaining} included minutes remaining (${used}/${included} used, 0 paid).`
      : `Private repository has ${remaining} included minutes remaining (${used}/${included} used, ${paid} paid): flip the repo public or set vars.CI_RUNNER to self-hosted labels before enabling heavy jobs.`,
  };
}

async function getJson(apiBase, path, token, fetchImpl = fetch) {
  const response = await fetchImpl(`${apiBase}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'opensquadron-runner-budget',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub REST ${path} returned HTTP ${response.status}`);
  }
  return response.json();
}

export async function checkRunnerBudget({
  repository,
  token,
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (!repository || !repository.includes('/')) {
    throw new Error('repository must be in owner/name format');
  }
  const [owner] = repository.split('/');
  const repoInfo = await getJson(apiBase, `/repos/${repository}`, token, fetchImpl);
  const visibility = repoInfo.private ? 'private' : 'public';
  const ownerType = repoInfo.owner?.type === 'Organization' ? 'orgs' : 'users';

  let billing = null;
  let billingError = null;
  if (visibility === 'private') {
    try {
      billing = await getJson(apiBase, `/${ownerType}/${owner}/settings/billing/actions`, token, fetchImpl);
    } catch (error) {
      billingError = error.message;
    }
  }

  return {
    repository,
    visibility,
    ownerType,
    billing,
    billingError,
    evaluation: evaluateBillingStatus({ visibility, billing }),
  };
}

export function parseArgs(argv) {
  const opts = { root: process.cwd(), repo: undefined, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--repo' && i + 1 < argv.length) opts.repo = argv[++i];
    else if (arg === '--root' && i + 1 < argv.length) opts.root = resolve(argv[++i]);
    else throw new Error(`unknown or incomplete option: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const decision = readRepoDecision(opts.root);
  const repository = opts.repo || process.env.GITHUB_REPOSITORY || decision.repo;
  const token = process.env.BILLING_TOKEN || process.env.GITHUB_TOKEN || '';

  if (opts.dryRun || !token) {
    const [owner] = repository.split('/');
    console.log(
      JSON.stringify(
        {
          mode: 'offline',
          repository,
          decision,
          endpoints: [
            `GET /repos/${repository}`,
            `GET /orgs/${owner}/settings/billing/actions`,
          ],
          note: 'Set BILLING_TOKEN (or GITHUB_TOKEN with org billing read) to run live once the remote exists.',
        },
        null,
        2,
      ),
    );
    return;
  }

  const report = await checkRunnerBudget({
    repository,
    token,
    apiBase: process.env.GITHUB_API_URL || 'https://api.github.com',
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`RUNNER_BUDGET_ERROR ${error.message}`);
    process.exitCode = 1;
  });
}
