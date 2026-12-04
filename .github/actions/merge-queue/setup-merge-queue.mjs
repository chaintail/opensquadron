#!/usr/bin/env node
/**
 * Configure GitHub repository settings and the main branch Merge Queue ruleset
 * so off-loop pull requests with a green `fast` gate merge automatically.
 *
 * Defaults to --dry-run (offline, prints the exact REST payloads).
 * Pass --apply with GITHUB_TOKEN (admin:repo / Administration: Read & Write)
 * once the remote repository is created.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULESET_NAME = 'opensquadron-main-merge-queue';
export const REQUIRED_CHECK_CONTEXT = 'fast';

export function readDefaultRepository(root) {
  const ownerPath = join(root, 'docs/decisions/owner.json');
  if (!existsSync(ownerPath)) return 'chaintail/opensquadron';
  const data = JSON.parse(readFileSync(ownerPath, 'utf8'));
  const repoDecision = (data.decisions ?? []).find((d) => d.key === 'repo');
  const chosen = repoDecision?.answered ? repoDecision.answer?.repo : repoDecision?.default?.repo;
  return chosen || 'chaintail/opensquadron';
}

export function buildRepositorySettingsPayload() {
  return {
    allow_auto_merge: true,
    delete_branch_on_merge: true,
  };
}

export function buildMergeQueueRulesetPayload({
  mergeMethod = 'MERGE',
  requiredContexts = [REQUIRED_CHECK_CONTEXT],
  timeoutMinutes = 20,
} = {}) {
  return {
    name: RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    conditions: {
      ref_name: {
        include: ['refs/heads/main'],
        exclude: [],
      },
    },
    rules: [
      { type: 'deletion' },
      { type: 'non_fast_forward' },
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          do_not_enforce_on_create: false,
          required_status_checks: requiredContexts.map((context) => ({ context })),
        },
      },
      {
        type: 'merge_queue',
        parameters: {
          merge_method: mergeMethod,
          max_entries_to_build: 5,
          min_entries_to_merge: 1,
          max_entries_to_merge: 5,
          min_entries_to_merge_wait_minutes: 0,
          grouping_strategy: 'ALLGREEN',
          check_response_timeout_minutes: timeoutMinutes,
        },
      },
    ],
  };
}

async function apiRequest({ apiBase, path, method = 'GET', token, body, fetchImpl = fetch }) {
  const response = await fetchImpl(`${apiBase}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'opensquadron-merge-queue-setup',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub REST ${method} ${path} returned ${response.status}: ${text.slice(0, 300)}`);
  }
  return response.status === 204 ? null : response.json();
}

export async function applyMergeQueueSetup({
  repository,
  token,
  mergeMethod = 'MERGE',
  apiBase = 'https://api.github.com',
  fetchImpl = fetch,
}) {
  if (!repository || !repository.includes('/')) {
    throw new Error('repository must be in owner/name format');
  }
  if (!token) {
    throw new Error('GITHUB_TOKEN with repository administration permission is required for --apply');
  }

  const repoPayload = buildRepositorySettingsPayload();
  const rulesetPayload = buildMergeQueueRulesetPayload({ mergeMethod });

  await apiRequest({
    apiBase,
    path: `/repos/${repository}`,
    method: 'PATCH',
    token,
    body: repoPayload,
    fetchImpl,
  });

  const existing = await apiRequest({
    apiBase,
    path: `/repos/${repository}/rulesets?includes_parents=false`,
    method: 'GET',
    token,
    fetchImpl,
  });

  const match = Array.isArray(existing) ? existing.find((r) => r.name === RULESET_NAME) : null;
  const saved = match
    ? await apiRequest({
        apiBase,
        path: `/repos/${repository}/rulesets/${match.id}`,
        method: 'PUT',
        token,
        body: rulesetPayload,
        fetchImpl,
      })
    : await apiRequest({
        apiBase,
        path: `/repos/${repository}/rulesets`,
        method: 'POST',
        token,
        body: rulesetPayload,
        fetchImpl,
      });

  return {
    repository,
    action: match ? 'updated' : 'created',
    rulesetId: saved?.id ?? null,
    rulesetName: RULESET_NAME,
  };
}

export function parseArgs(argv) {
  const opts = { root: process.cwd(), repo: undefined, apply: false, mergeMethod: 'MERGE' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--repo' && i + 1 < argv.length) opts.repo = argv[++i];
    else if (arg === '--root' && i + 1 < argv.length) opts.root = resolve(argv[++i]);
    else if (arg === '--merge-method' && i + 1 < argv.length) opts.mergeMethod = argv[++i].toUpperCase();
    else throw new Error(`unknown or incomplete option: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repository = opts.repo || process.env.GITHUB_REPOSITORY || readDefaultRepository(opts.root);
  const repoPayload = buildRepositorySettingsPayload();
  const rulesetPayload = buildMergeQueueRulesetPayload({ mergeMethod: opts.mergeMethod });

  if (!opts.apply) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          repository,
          requests: [
            { method: 'PATCH', path: `/repos/${repository}`, body: repoPayload },
            { method: 'POST_OR_PUT', path: `/repos/${repository}/rulesets`, body: rulesetPayload },
          ],
        },
        null,
        2,
      ),
    );
    return;
  }

  const result = await applyMergeQueueSetup({
    repository,
    token: process.env.GITHUB_TOKEN ?? '',
    mergeMethod: opts.mergeMethod,
    apiBase: process.env.GITHUB_API_URL || 'https://api.github.com',
  });
  console.log(
    `SETUP_MERGE_QUEUE repository=${result.repository} ruleset=${result.rulesetName} action=${result.action} id=${result.rulesetId}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`SETUP_MERGE_QUEUE_ERROR ${error.message}`);
    process.exitCode = 1;
  });
}
