# OpenSquadron

An open-source treasury client for [Squads v4](https://squads.xyz) multisigs on Solana. It reads a squadron's treasury, decodes what its members are asked to sign, and keeps the signing decision on the signer's own device.

OpenSquadron is an independent project. It is not affiliated with Squads Labs.

## What is in this repository

| Part | Where | State on `main` |
|---|---|---|
| Contracts: the shared types, JSON Schema, OpenAPI document and fixtures | `packages/contracts` | Built. Every other package imports its types and none redefines them. |
| Squads golden vectors, generated offline by `@sqds/multisig` itself | `packages/vectors` | Built. Five vector files with a pinned manifest. |
| In-process chain test harness: Squads and recorded venue programs in LiteSVM | `packages/testkit` | Built. Runs a full create, propose, approve, execute lifecycle with no network. |
| Design tokens | `packages/ui-tokens` | Built. One token file feeds the web theme. |
| Web shell: wallets, watch-only mode, settings, folder-registered screens and panels | `apps/web` | Built. Screens are added by folder; none beyond the shell is shipped yet. |
| Device gate server: builds device compatibility transactions, never sends or signs | `tools/gate-server` | Built. |
| Server, agent, MCP, risk, market, decode, txcheck, solana RPC client, Squads builders, venue adapters, Android and iOS apps | the other folders under `packages/` and `apps/` | Reserved workspaces and folders. They hold their interface files only; the features are not built yet and are not described as working here. |

## Setup

Requirements: Node 24 (see `.nvmrc`) and npm. The root `package.json` refuses other major versions.

```sh
git clone https://github.com/chaintail/opensquadron.git
cd opensquadron
npm ci
npm run typecheck
npm test
```

`npm ci` installs exactly what `package-lock.json` records. No key, account or network connection is needed for these commands: tests run on fixtures, golden vectors and the in-process testkit.

Run the web app:

```sh
npm -w @opensquadron/web run dev      # http://localhost:5173
npm -w @opensquadron/web run build    # static build in apps/web/dist
```

Check the Squads golden vectors against a fresh run of the oracle:

```sh
node packages/vectors/src/squads/generate.ts --check
```

Run one workspace on its own:

```sh
npm -w @opensquadron/testkit test
npm -w @opensquadron/contracts test
```

### Environment

Copy `.env.example` to `.env` to set anything optional. Every variable is listed there with what it does; with none set the web app runs against the public Solana endpoint. Real keys never go into the repository: `.env` is ignored by git, and secrets reach the server through its environment.

## Architecture

Two paths run through the system, and they never mix.

- **Signing path.** Anything a human signs is decoded on that human's device, from accounts that device read from two independent RPC endpoints and compared byte for byte. No server is trusted for it and no server holds a user key.
- **Read path.** Valuations, positions, risk, intelligence and agent output are projections. The web app computes them in the browser from the packages; phones read them from the server. A multisig keeps working with only an RPC URL.

The repository is an npm workspaces monorepo:

```
packages/   TypeScript packages shared by web, server, agent and MCP
apps/web    React, Vite and Tailwind web app, deployed as a static site
apps/server Node 24 server process (read path, agent host, MCP host)
apps/android, apps/ios   native approver apps, built with their own toolchains
tools/      rigs, gate tools and proof scripts
proof/      gate results as files; code that depends on a gate reads its file
docs/       architecture, decisions, listings, video
```

Rules the code follows:

- `@opensquadron/contracts` is the single source of shared types. Packages import each other by name through their index, never by deep path.
- `contracts`, `risk` and `policy` have no runtime dependency on other workspace packages.
- Money is an exact decimal string and raw token amounts are decimal integer strings. Every market value carries its source, its age and the endpoint it came from.
- Screens and detail panels register by folder. An unfinished screen is not in the build; there are no feature flags.
- Wording for decoded actions lives in one table that all apps render from.

The full architecture, with the order of checks before a signature unlocks, is in [docs/architecture/overview.md](docs/architecture/overview.md) and [docs/architecture/signing-path.md](docs/architecture/signing-path.md). Contributor rules are in [AGENTS.md](AGENTS.md).

## Security model

The trust rule, stated exactly:

> A device signs only what it decoded itself from accounts read from two independent RPC endpoints. No server holds a user key. The agent's key can propose and nothing else, enforced by the Squads program.

What follows from it:

- **No custody.** OpenSquadron never holds a member key. The web app signs through the wallet the user connects (wallet-standard), and holds no key itself. The one server-held key the design allows belongs to the optional treasury agent. It is an Initiate-only member: the Squads program lets it create a proposal and refuses its vote and its execute.
- **Two endpoints, byte for byte.** The Multisig, Proposal and VaultTransaction accounts, and every lookup table they name, are read from two independent endpoints. If the bytes differ, the signer sees a Stop that cannot be acknowledged. The endpoint pair is configurable in Settings; a user-set RPC replaces the public one, and the two must be different hosts.
- **Decode before sign.** A Squads approve does not commit to the content of the proposal, so whoever serves the VaultTransaction account decides what the signer sees. That is why the device decodes the account it read itself, and why no server sits in this step.
- **Servers are read path only.** A server may cache, value and notify. It is never used to decide what a signature authorises.

Status today: this repository ships the contracts that define these checks, the offline golden vectors the device codecs are pinned against, the web shell with its two-endpoint settings and wallet connection, and the test harness. The device-side verification and decoder packages are reserved and not built yet. Until they are, nothing in this repository asks a user to sign a Squads transaction.

The design and the order of checks are in [docs/architecture/signing-path.md](docs/architecture/signing-path.md).

## Notices

OpenSquadron is licensed under the Apache License, Version 2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).

- Independent open-source project. Not affiliated with Squads Labs.
- Squads v4 access uses [`@sqds/multisig`](https://www.npmjs.com/package/@sqds/multisig) 2.1.4 (MIT). The golden vectors are generated by that package and pin the byte-level behaviour of every other client.
- Test inputs: the testkit loads deployed Solana program binaries recorded from mainnet-beta. They are test inputs only; the Apache-2.0 licence of this repository does not relicense them. See `packages/testkit/NOTICE`. The in-process harness is adapted from code under the ISC licence, named in that file.
- Runtime dependencies keep their own licences (React, Vite, `@solana/web3.js`, LiteSVM and others, mostly MIT); `package-lock.json` records every version.
- Code ported from other projects keeps its original copyright and licence notice at the top of the file, and each source is listed in `NOTICE` when it is added.
