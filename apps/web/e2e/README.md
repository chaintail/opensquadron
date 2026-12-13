# Web browser suite (QA-01)

Consolidated Playwright browser suite for `@opensquadron/web`, plus a separate rehearsal approval
harness backed by `proof/rig.json` and proven offline against `@opensquadron/testkit` (LiteSVM).

## Contents

| Path | Role |
|---|---|
| `playwright.config.ts` | Fixture browser suite across desktop (`1280x800`) and phone (`390x844`) viewports against the Vite development server (`--bypass-lock`, port `5501`) |
| `fixture-screens.spec.ts` | Covers every merged web feature route (including creation, activity, import, market and AI apps) and detail panels (`venue`, `intel`, `why`) with zero page errors and zero horizontal overflow |
| `member-recovery.spec.ts` | Follows the keyboard and touch journey from first launch through Members and Activity to a saved transfer. Verifies the correct squadron and network, receipt retention and a blocked duplicate when providers disagree. |
| `sign-flows.spec.ts` | Covers S11 signing flows with an injected wallet: approve, countdown, execute simulation gate, keeper settlement (`filled`, `refunded`, `failed`), danger acknowledgement, endpoint mismatch fail-closed, reject/retry, watch-only |
| `playwright.rehearsal.config.ts` | Production-build (`vite preview`, port `5502`) runner for the live signing engine (`WEB-07`) and live provider (`WEB-02b`) |
| `rehearsal-approve.spec.ts` | Injected Ed25519 wallet approve through S11 (Node-bridged signing so no secret key enters the browser); runs offline on `@opensquadron/testkit` by default and against `proof/rig.json` when `OSQ_REHEARSAL_MODE=mainnet` |
| `rehearsal-payment.spec.ts` | Two members recover, vote and execute one two-recipient SOL proposal. Loopback testkit only, with separate desktop and phone storage and touch input in Chromium. |
| `rehearsal/litesvm-rpc.ts` | Dual-endpoint JSON-RPC 2.0 HTTP server (`127.0.0.1` + `localhost`) over LiteSVM with real Squads v4 `sigverify: true` and tamper injection |
| `rehearsal/rig.ts` | Loads the `proof/rig.json` rehearsal squadron, parses `OSQ_REHEARSAL_VOTER_KEY` from CI secret without leaking material, and writes approval receipts |
| `rehearsal/flow.ts` | Shared live-engine approve helper used by offline Node verification and scheduled rehearsal discovery |
| `rehearsal/rehearsal.test.ts` | Offline `node --test` proof of `createLiveProvider` + `createLiveEngine` + `verifyPrepared` + Ed25519 sign + Squads v4 execution + mismatch fail-closed |
| `suite.test.ts` | Offline checks for route coverage and selector integrity |

## Commands

```bash
# Offline typecheck and unit/testkit tests
npm run typecheck
npm -w @opensquadron/web test

# Fixture browser suite (CI / run-box)
npm -w @opensquadron/web run e2e

# Shell signing checks in the same Chromium installation
(
  cd apps/web
  export CHROME_PATH="$(node -p 'require("playwright").chromium.executablePath()')"
  PORT=5503 npx --no-install playwright test -c src/app/e2e/playwright.config.ts signing.spec.ts --workers=1 --forbid-only
)

# Production-build approval and payment on a local testkit chain (CI / run-box)
npm -w @opensquadron/web run build
OSQ_REHEARSAL_MODE=testkit npx --workspace @opensquadron/web playwright test -c e2e/playwright.rehearsal.config.ts
```

## What the two-member check proves

The browser runs the built app against a local Squads program. The test hides signature status at both RPC origins after submission and closes the submitting tab. A second tab must find a minimal public receipt, check it with zero further send requests, and open the correct proposal. One approval leaves it active, the other starts a delay. The test advances the local clock, executes once and verifies both recipients' balances and the exact vault debit. Identical bytes broadcast to multiple providers count as one transaction.

Both RPCs use the same local ledger. This check cannot attest to independent providers, real wallet app switching, device storage, live funds or a physical touch screen. No keys or endpoints from the live rehearsal are used by this payment spec.

## Wiring outside `apps/web/e2e`

- `apps/web/package.json`: `e2e` runs `playwright test -c e2e/playwright.config.ts`; `@opensquadron/testkit` is a devDependency.
- The public workflow in `.github/workflows/web-e2e.yml` runs the fixture suite for web and package pull requests. It then runs the shell’s `signing.spec.ts` on desktop and phone with one worker. The shell checks cover a wallet disconnect, account switch and late response during a signing review. The fixture wallet and RPC responses are local. Funded rehearsals stay outside this workflow.
- `ops/run-box/web-gate-remote.sh` runs `e2e/playwright.config.ts` as suite `e2e`.
