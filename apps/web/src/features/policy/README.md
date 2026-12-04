# S23 Policy

Route `/s/:multisig/policy`. Spec: `docs/design/screens/cut23/S23-policy.md`.

Design intent: two breaches first, then ten rules as ticks and crosses, then the four the chain enforces. Targets at 1280 and 390 px: breach summary top 0.16 (desktop) of window height, first rule row top at most 0.30, rule row 52 px (64 px on phones, two lines), one filled button, 62% rules and 38% version card, hold 1100 ms.

## Signing path

The wallet signs `policySigningMessage` (squadron, version, hash) after a hold. What comes back is checked on this device with `checkPolicy` (hash, a human member's key, the signature, a rising version) before it is stored. A policy read from the server is checked the same way before it is shown as in force; a failed check reads as "Could not read the policy."

## Data

Core hooks: `useSquadron`, `useRisk`, `useOverview`, `usePrices`, `usePools`. `usePolicy` and the agent's last read are not in `src/data/api` yet, so `client.ts` bridges them (server client for releases, local-storage client behind `import.meta.env.DEV`). Moving them to the data layer changes imports in this folder only.

## Checks

From the repository root:

    npm -w @opensquadron/web test
    npx playwright test -c apps/web/src/features/policy/tests/playwright.config.ts
    node apps/web/src/features/policy/tests/capture.ts [directory]

The browser checks run Chrome (`CHROME`, default `/usr/bin/google-chrome`) against a test page with a wallet-standard wallet that holds a fixed test key. Not run here: a live server (no `PUT` route or member session exists yet), a real wallet app, night renders (the night palette is not in `packages/ui-tokens`).

## Change requests

- D-03 (`packages/ui-web`): rule row, attribution row (line form), `out` and `refresh` glyphs, number field with a unit after it, switch, a "sign" verb for hold-to-confirm (`HoldSign` here is the same button), provider names spelled as the G-CG1 file spells them ("Coingecko"; `SOURCE_NAMES` has "CoinGecko").
- Data layer (`apps/web/src/data`): `usePolicy`, `useAgent`, `useAgentRuns` (named in `AGENTIC_DATA_HOOKS`).
- Contracts: `Policy` has no signing time, so the version card cannot show "Signed 3 Dec 14:02"; `AgentRunRecord` has a policy hash but no version, so an older agent version reads "Agent reads an older version" unless the server sends it; no per-day count of agent proposals, so "1 today" is not shown.
- Server: `GET` and `PUT /v1/squadrons/:multisig/policy` with the member session.
- S23 word list: "Connect a wallet to edit", "Only members edit the policy", "This wallet cannot sign a message.", "Enter a number from 0." and the other bounds, "Agent reads an older version".
- Shell: at 390 px the top bar's two controls stack to a 112 px header, which alone puts the breach summary at 0.22 of window height against the 0.16 target; one 56 px row gives 0.15.
- Members screen (S12): the on-chain rows link to `/s/:multisig/members`, which opens when that screen is in the build.
