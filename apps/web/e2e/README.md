# Web browser suite (QA-01)

Consolidated Playwright browser suite for `@opensquadron/web`, plus the scheduled rehearsal approve
harness backed by `proof/rig.json` and proven offline against `@opensquadron/testkit` (LiteSVM).

## Contents

| Path | Role |
|---|---|
| `playwright.config.ts` | Fixture browser suite across desktop (`1280x800`) and phone (`390x844`) viewports against the Vite development server (`--bypass-lock`, port `5501`) |
| `fixture-screens.spec.ts` | Covers every merged web feature route (`Landing`, `Proof`, `S01`–`S26`) and detail panels (`venue`, `intel`, `why`) with zero page errors and zero horizontal overflow |
| `sign-flows.spec.ts` | Covers S11 signing flows with an injected wallet: approve, countdown, execute simulation gate, keeper settlement (`filled`, `refunded`, `failed`), danger acknowledgement, endpoint mismatch fail-closed, reject/retry, watch-only |
| `playwright.rehearsal.config.ts` | Production-build (`vite preview`, port `5502`) runner for the live signing engine (`WEB-07`) and live provider (`WEB-02b`) |
| `rehearsal-approve.spec.ts` | Injected Ed25519 wallet approve through S11 (Node-bridged signing so no secret key enters the browser); runs offline on `@opensquadron/testkit` by default and against `proof/rig.json` when `OSQ_REHEARSAL_MODE=mainnet` |
| `rehearsal/litesvm-rpc.ts` | Dual-endpoint JSON-RPC 2.0 HTTP server (`127.0.0.1` + `localhost`) over LiteSVM with real Squads v4 `sigverify: true` and tamper injection |
| `rehearsal/rig.ts` | Loads the `proof/rig.json` rehearsal squadron, parses `OSQ_REHEARSAL_VOTER_KEY` from CI secret without leaking material, and writes approval receipts |
| `rehearsal/flow.ts` | Shared live-engine approve helper used by offline Node verification and scheduled rehearsal discovery |
| `rehearsal/rehearsal.test.ts` | Offline `node --test` proof of `createLiveProvider` + `createLiveEngine` + `verifyPrepared` + Ed25519 sign + Squads v4 execution + mismatch fail-closed |
| `suite.test.ts` | Offline checks for route coverage, selector integrity, and self-hosted CI workflow compliance |
| `ci/web-e2e.yml` | Self-hosted GitHub Actions workflow (`[self-hosted, linux, x64, opensquadron-ci]`) for fixture E2E, offline testkit rehearsal, and scheduled mainnet rehearsal approve |

## Commands

```bash
# Offline typecheck and unit/testkit tests
npm run typecheck
npm -w @opensquadron/web test

# Fixture browser suite (CI / run-box)
npm -w @opensquadron/web run e2e -- -c e2e/playwright.config.ts

# Production-build rehearsal approve on local testkit chain (CI / run-box)
npm -w @opensquadron/web run build
npx --workspace @opensquadron/web playwright test -c e2e/playwright.rehearsal.config.ts
```

## Integration change requests

Because `QA-01` owns `apps/web/e2e/**` only:

1. Add `apps/web/playwright.config.ts` (`export { default } from "./e2e/playwright.config.ts";`) or update `apps/web/package.json` `"e2e"` to `playwright test -c e2e/playwright.config.ts`, and add `"@opensquadron/testkit": "*"` to `apps/web/package.json` `devDependencies`.
2. Copy `apps/web/e2e/ci/web-e2e.yml` to `.github/workflows/web-e2e.yml`.
3. Extend `ops/run-box/web-gate-remote.sh` to discover `apps/web/e2e/playwright.config.ts` as suite `e2e`.
