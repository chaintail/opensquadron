# AGENTS.md

Rules for every contributor to this repository, human or agent. Read this file before your first change.

## Two paths

- **Signing path.** Anything a human signs is decoded on that human's device, from accounts that device read from two independent RPC endpoints and compared byte for byte. No server is trusted for it and no server holds a user key. A mismatch between the two endpoints is a Stop that cannot be acknowledged.
- **Read path.** Valuations, positions, risk, intelligence and agent output are projections. Web computes them in the browser from the packages; phones read them from the server. A multisig keeps working with only an RPC URL.

If a change would put a server, a cache or a single endpoint into the signing path, it is wrong; stop and raise it.

## Layout

- `packages/<name>`: TypeScript workspaces shared by web, server, agent and MCP.
- `apps/web`, `apps/server`: npm workspaces. `apps/android` (Kotlin, Gradle) and `apps/ios` (SwiftUI, xcodegen) build with their own toolchains.
- `tools/`, `proof/`, `docs/`, `scripts/`: rigs, gate tools, proof files, documentation and guard scripts.

## Commands

```
npm ci                                   # install exactly what package-lock.json records
npm run typecheck                        # every workspace
npm test                                 # every workspace (node --test)
npm -w @opensquadron/<name> run <script> # one workspace
```

Node 24 is required (`.nvmrc`). TypeScript runs directly on Node through type stripping, so source must use erasable syntax only: no `enum`, no `namespace`, no constructor parameter properties. Relative imports carry the `.ts` extension. Tests are `*.test.ts` files run by `node --test`.

## Ownership

- One task, one branch, one pull request. Each task works in its own worktree and touches only the globs its line in `OWNERS.md` grants. `scripts/guards/check-ownership` enforces this.
- `OWNERS.md` is generated from the task graph by `node scripts/owners.mjs <tasks.json>`. Never edit it by hand.
- Shell tasks may seed empty index files in folders a later task owns; ownership passes to that later task.
- Integration tasks may patch files of the tasks they depend on, once those are merged.
- Frozen files: `packages/contracts`, `packages/ui-tokens/tokens.json`, `packages/vectors/out`, every workspace `package.json`, and `package-lock.json`. Change them only through a contract change request; the contracts owner batches requests into one pull request at the fixed checkpoints.
- Push and report. Never wait on CI; the merge queue reads the result.

## Contracts and boundaries

- A package exposes only what `@opensquadron/contracts` declares. Packages import each other by package name through their index, never by deep path.
- Packages with areas (`squads`, `decode`, `risk`, `market`, `intel`, `agent`, `mcp`, the venues) re-export each `src/<area>/index.ts` from `src/index.ts`. The area owner edits only the area's own files.
- `contracts`, `risk` and `policy` have no runtime dependency on other workspace packages.
- `agent` and `mcp` keep server-only code (keys, storage, network services) behind their `./server` export. `apps/web` imports nothing server-only and no secret name.
- Gate results are files under `proof/gates/`. Code that depends on a gate reads that file; nobody edits code to record a gate result.
- Wording for decoded actions lives in one table, `packages/decode/src/words/wording.json`. All three apps render from it.

## Exact decimals

- Money is an exact decimal string. Raw token amounts are decimal integer strings. Never hold money, prices or token amounts in a JavaScript `number`, a Kotlin `Double` or a Swift `Double`.
- Every market value is a `Reading` carrying its source, its age and the endpoint it came from.
- Venue SDK floats and native numbers are converted to exact strings at the adapter boundary and never travel further.
- Arithmetic on money goes through `@opensquadron/risk` exact helpers. Rounding is explicit and named at the call site.

## No switches

- No feature flags, hidden routes, empty tabs or stub screens in a build. An unfinished screen is simply not in the build.
- Screens, detail panels and server routers register by folder:
  - web screens: `apps/web/src/features/<name>/route.tsx`; detail panels: `apps/web/src/panels/<DetailPanelId>/panel.tsx`;
  - server routers: `apps/server/src/routes/<area>/index.ts`;
  - Android: `feature/<name>/Feature.kt` and `panel/<id>/Panel.kt`; iOS: `App/Features/<Name>/Feature.swift`.
- A screen task creates its own folder and touches nothing else.

## Craft

- Every screen is specified at desktop width and at 390 px and is built from the design tokens; no raw colours or sizes in screen code.
- Every signature goes through hold-to-confirm. Pre-approval simulation is tagged "Simulated as vault"; the execute simulation gates the execute button.
- Product text speaks in the product's voice. Fixture strings never reach a release build.
- Tests run on fixtures, vectors or the testkit. Live mainnet runs belong to gate, proof and integration tasks.
- Never commit a secret, a private key or a key array. Secrets live in the host secret store and reach the server through its environment.
- Code from other projects is ported only with its licence notice kept, and only from sources `docs/decisions/owner.json` allows.
- State facts you have not checked as unchecked, and name the test that settles them.

## Git

- The commit identity is preconfigured on every host. Never set or override it: no `git config user.name` or `user.email`, no `git -c user.*`, no `--author`, no `GIT_AUTHOR_*` or `GIT_COMMITTER_*` variables.
- Keep existing hooks; never bypass them.
- Do not rewrite published history on `main` or a release branch.
