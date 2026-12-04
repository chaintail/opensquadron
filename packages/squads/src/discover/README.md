# Squadron discovery

`discoverSquadrons(deps, wallet, options?)` lists the multisigs that name a wallet as a member. It supplies addresses to the read path. It is never evidence for signing: load each squadron through verified two-endpoint reads first.

## Methods

- `signature-history`: reads the wallet's signature history (newest first, failed transactions skipped), collects the accounts those transactions name, reads them in batches, and keeps the Squads multisigs that list the wallet. Needs a `DiscoveryHistory` source.
- `member-offset`: `getProgramAccounts` on the Squads program with the Multisig discriminator and the wallet's key at a member offset. Members are stored sorted by key, so the offset depends on the wallet's rank; ranks 0 to `maxRank` are probed under both rent-collector layouts (`none` and `some`). Offsets are in `layout.ts`.

The first method in the order that finds multisigs answers. A method that errors is recorded in `attempts` and the next one runs. If every method errors, `DiscoveryError` carries all attempts.

## G-D1 result

Order and limits come from `proof/gates/d1.json`, passed in as parsed JSON (`deps.gate`). Only a `pass` result is used; a missing file, `fail` or `skipped` leaves the defaults (signature history, then member offsets; limits in `gate.ts`). A malformed file throws. `endpoints` entries keyed by hostname override the top level for that endpoint.

## Cache

One entry per wallet, `cacheTtlMs` (default 60 s), shared by concurrent callers. A failed run is not cached. `refresh: true` replaces the entry.

## Live check

`OPENSQUADRON_RPC_URL=<endpoint> node packages/squads/src/discover/live.ts [wallet]` runs discovery on mainnet with reads only. The G-D1 measurements on the hosted plan are not yet recorded, so the defaults apply until `proof/gates/d1.json` exists.
