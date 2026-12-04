# OpenSquadron CI Fast Gate and Merge Queue

This folder holds the composite actions, planning helpers, merge-queue automation, stale-run cleanup, runner-budget check, and workflow validator used by `.github/workflows/fast.yml` and `.github/workflows/cancel-stale.yml`.

All scripts run on Node 24 built-ins with no third-party runtime dependencies.

## Workflows

| Workflow | File | Triggers | Responsibility |
| --- | --- | --- | --- |
| `fast` | `.github/workflows/fast.yml` | `pull_request`, `merge_group`, `push` (`main`, `release/**`), `workflow_dispatch` | Plans affected workspaces, runs repository guards (`scripts/guards/all`), runs `typecheck` and `test` for affected workspaces, and updates PR auto-merge state for same-repo PRs. |
| `cancel-stale` | `.github/workflows/cancel-stale.yml` | `pull_request` (`synchronize`, `closed`, `converted_to_draft`), `merge_group` (`destroyed`), `workflow_dispatch` | Cancels superseded or closed-PR workflow runs across all workflows in the repository. |

## Runner Selection

The repository is private and never uses GitHub-hosted runners. Both workflows run on the self-hosted labels `[self-hosted, linux, x64, opensquadron-ci]` and name their runner default in one place per workflow (`fast` job in `fast.yml`, with `auto-merge` inheriting `needs.fast.outputs.runner`; `cancel-stale` job in `cancel-stale.yml`).

To point both workflows at other self-hosted runner labels without editing any workflow file, set the repository variable `CI_RUNNER`:

- Single label: `self-hosted`
- Label array (JSON): `["self-hosted","linux","x64"]`

## Expected Secrets and Repository Variables

No secret values are stored in the repository.

| Name | Kind | Required | Purpose |
| --- | --- | --- | --- |
| `GITHUB_TOKEN` | Built-in secret | Automatic | Read-only in `fast`; `actions:write` in `cancel-stale`; fallback for `auto-merge`. |
| `MERGE_QUEUE_TOKEN` | Repository secret | Optional | Fine-grained PAT or GitHub App token (`contents:write`, `pull-requests:write`) if organization policy requires a non-`GITHUB_TOKEN` actor to enqueue PRs into the merge queue and trigger `merge_group` checks. |
| `BILLING_TOKEN` | Local env only | Optional (manual check) | Token with organization billing read scope used only when running `.github/actions/runner-budget/check-billing.mjs` locally against a private repository. |
| `CI_RUNNER` | Repository variable | Optional | Runner label or JSON array of labels (default `["self-hosted","linux","x64","opensquadron-ci"]`). |
| `AUTO_MERGE_PAUSED` | Repository variable | Optional | Set to `true` to pause automatic merge-queue enqueueing across the repository. |
| `CI_MERGE_METHOD` | Repository variable | Optional | `MERGE` (default), `SQUASH`, or `REBASE`. |

## Merge Queue and Auto-Merge Policy

A pull request automatically enables auto-merge and enters the merge queue without the steward only when every condition holds:

1. The `fast` job passes (all five repository guards, affected workspace `typecheck` and `test`, and script/workflow tests when changed).
2. The PR targets `main`, is not a draft, and originates from the same repository (never a fork).
3. The head branch follows `task/<ID>` and the task is off-loop and not an integration pass task (loop tasks from `PLAN.md` section 6.14 and integration pass tasks route to the steward).
4. Zero frozen files are changed (`package.json`, `package-lock.json`, `packages/contracts/**`, `packages/vectors/out/**`, `packages/ui-tokens/tokens.json`, workspace `package.json` manifests).
5. None of the steward labels (`contract-cr`, `steward-review`, `hold-merge`, `do-not-merge`, `loop-task`, `integration-task`) are present and `AUTO_MERGE_PAUSED` is not `true`.

If a PR previously had auto-merge enabled and later becomes ineligible (for example, a steward adds `hold-merge` or `contract-cr`), the `auto-merge` job disables auto-merge.

### Repository Bootstrap Once the Remote Exists

Preview the repository settings and `main` merge-queue ruleset payloads offline:

```sh
node .github/actions/merge-queue/setup-merge-queue.mjs --dry-run
```

Apply once the remote repository exists (`GITHUB_TOKEN` needs repository administration permission):

```sh
node .github/actions/merge-queue/setup-merge-queue.mjs --apply --repo chaintail/opensquadron
```

Check visibility and private-repo included Actions minutes before enabling heavy Android jobs while private:

```sh
node .github/actions/runner-budget/check-billing.mjs --dry-run
```

## Local Offline Verification

```sh
node .github/actions/validate/validate-workflows.mjs
node --test .github/actions/fast-gate/fast-gate.test.mjs \
  .github/actions/merge-queue/merge-queue.test.mjs \
  .github/actions/cancel-stale/cancel-stale.test.mjs \
  .github/actions/runner-budget/check-billing.test.mjs \
  .github/actions/validate/validate-workflows.test.mjs
```
