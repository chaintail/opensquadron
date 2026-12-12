# Proposal explanation

The proposal detail page discovers this panel by folder. A human proposal has no agent card. On a connected mainnet deployment the panel checks the registered agent, the current wallet's membership and the creation of the selected proposal. Reading a private run requires an active member session. Sign-in starts only when the user chooses it.

## What the link proves

Squads stores the vault message without the creation memo. On the proposal page, `inspectAgentProposal` checks the transaction PDA’s finalized history on both configured providers. It inspects up to six successful transactions among the most recent 25 entries, starting with the oldest. A run page already has the claimed signature and can call `verifyRunProposal` directly.

The verifier requires two independent mainnet providers, a current Clock reading, matching accounts at derived addresses and a registered creator whose only permission is Initiate. The successful creation must include the expected agent signer, Squads creation instructions, proposal PDA and exact run memo. Inline messages must equal the stored bytes. For buffered creation, the final instruction must use the creator’s buffer PDA and the required six zero bytes. Both paths require the executable choice to compile to the stored vault message, including lookup indexes resolved with verified tables.

The authenticated response must identify this squadron, run, proposal index and creation signature. The verifier checks the canonical input hash, the unique chosen option and its memo. It checks membership again after the private read. A closed transaction, missing history, unavailable lookup table or revoked membership can prevent a historical explanation from being shown.

The rule, input readings, prose and projected effect come from the service. The input hash checks internal consistency. The finalized transaction establishes the proposal link and executable instructions. The explanation neither authorizes signing nor predicts settlement. Source ages use each reading’s observation time. A projection uses the chosen option’s exact decimal strings.

## Session boundaries

`service.ts` uses the approved app or deployment service only. The registration request has no credentials. The member fetcher supplied by the connection provider is the sole reader of private runs. `useExplanation.ts` binds a result to the connected adapter, wallet, grant, provider settings, proposal and roster. It aborts on replacement or unmount, clears the record in a hidden tab, and rechecks visible records every minute. The panel writes no member data to persistent storage or a query cache.

The explicit `AgentRunReaderProvider` remains available for isolated fixture journeys. Those records have no live proof badge. Both desktop and phone fixtures use the same detail panel.

## Offline checks

Run from the repository root with Node 24 and Playwright Chromium installed.

```sh
node --test apps/web/src/panels/why/*.test.ts
node node_modules/@playwright/test/cli.js test --config apps/web/src/panels/why/tests/playwright.config.ts --workers=1
```

`tests/member.spec.ts` uses a disposable sign-in key, synthetic chain accounts, and local responses to exercise the app without its development run reader. The layout cases cover widths 320, 390, 768 and 1280 in day and night mode. Set `WHY_REPORT` to an existing directory for geometry and contrast reports. These checks exercise the browser path without a deployed service, physical wallet or live transaction.
