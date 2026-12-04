# WEB-WIRE handoff

Primary: release startup mounts the verified live provider, settings and watch-only identity.
Secondary: repeatable Chrome integration checks, release graph inspection and public-read receipts.
The scarce external resource is the shared public RPC request budget. No VM lease is used.

Startup installs the browser Buffer before dynamically importing the app and SDKs. Development
alone imports devProvider; release source maps must contain live/provider.ts, one buffer/index.js,
and no fixture, testkit, server or development-provider module. The live layer's existing runtime
fallback sees the already installed Buffer and does not replace it.

Settings drive both verification endpoints and the optional market server URL. Changing network,
either RPC, server or watched address atomically replaces the provider and query cache. A missing
or invalid pair remains an explicit failed read. The shell connection dialog permits configuration
without a feature screen; its watch view shows every member, permission and the threshold without
connecting a wallet. The two complete Jupiter and Percolator adapters are registered with the
published gate files; Phoenix has no adapter implementation and is not registered. Proposal
intelligence runs package checks; absent history, valuation and simulation remain review/stop.

Execution evidence:
- npm run typecheck
- npm -w @opensquadron/web test
- node scripts/verify.mjs --offline
- npm -w @opensquadron/web run build
- node apps/web/src/app/release.check.ts --offline
- node apps/web/src/app/release.check.ts --mainnet
- node apps/web/src/app/release.check.ts --mainnet --relay

Build once before the browser checks. The explicit integration instrument uses installed
/usr/bin/google-chrome and playwright-core, never a wallet or transaction submission. It uses the
repository preview port 4173 (there is no .world/ports.yml); WEB_WIRE_PORT can override it. It closes
Chrome and its local server in finally. Offline replay uses the squads package's recorded public
smoke account, not invented chain data; it checks both members and threshold, endpoint mismatch,
missing secondary, settings recovery, exact u64 bytes and the 390 px layout. Receipts default to
/tmp/web-wire-evidence; WEB_WIRE_RECEIPTS selects another directory.

The direct mainnet failure is preserved in proof/direct-mainnet.json. A control sent the same
getMultipleAccounts with and without Origin: the default public RPC returned 403 with Origin and
200 without it. PublicNode permits browser account reads but refuses indexed GPA without a token.
OnFinality's documented public endpoint returned 429; dRPC's public endpoint requires a paid plan
and was not used. The --relay instrument exercises the supported optional-server read path:
its temporary /v1/rpc forwards only getMultipleAccounts/getProgramAccounts, raw and uncached, to
the default public endpoint; Chrome compares that upstream against PublicNode directly. This
proves real mainnet projections through a relay, not direct-browser availability of the default
RPC. No product proxy or signing implementation was added. No transaction or paid API was used.

Change requests outside this task:
1. RPC/deployment owner: supply a browser-accessible primary with indexed GPA, or deploy the
   existing read proxy with an explicitly independent upstream. Direct public-default browser
   access is not established; preserve the 403 evidence rather than claiming a direct pass.
2. Contracts/venue equity owner: expose complete per-account equity, fees and collateral plus
   liquidity, margin and stress inputs. Startup cannot supply a truthful treasury/venueBalances
   reader from position-only contracts. The live provider continues to refuse incomplete NAV/risk.
3. The wider SQ-03 creation/vote/config execution and member-removal allowance-cleanup browser
   lifecycle remains its own signing integration proof. This task proves bootstrap and u64 codec
   availability and performs read-only mainnet operations, not transaction lifecycle execution.

Chrome offline checks and the relay-assisted real-mainnet check pass. Direct browser access to
the default public endpoint remains blocked as documented above. Final receipts are pinned under
proof/ with source and output hashes; mandatory check receipts are linked by acceptance.json.
No remote or push is allowed. No job, Chrome process, local listener or lease is left running.
Next executable work belongs to the RPC/deployment and treasury contract owners via the change
requests above; bootstrap itself is ready for integration. Re-run the explicit direct instrument
after a browser-accessible primary is available. Signing lifecycle execution remains unproven.
