# Squadron discovery

`discoverSquadrons(deps, wallet, options?)` lists the multisigs that name a wallet as a member. It supplies addresses to the read path. It is never evidence for signing: load each squadron through verified two-endpoint reads first.

## Methods

- `signature-history`: reads the wallet's signature history (newest first, failed transactions skipped), collects the accounts those transactions name, reads them in batches, and keeps the Squads multisigs that list the wallet. Needs a `DiscoveryHistory` source.
- `member-offset`: `getProgramAccounts` on the Squads program with the Multisig discriminator and the wallet's key at a member offset. Members are stored sorted by key, so the offset depends on the wallet's rank; ranks 0 to `maxRank` are probed under both rent-collector layouts (`none` and `some`). Offsets are in `layout.ts`.

The first method in the order that finds multisigs answers. A method that errors is recorded in `attempts` and the next one runs. If every method errors, `DiscoveryError` carries all attempts.

## G-D1 result

Order and limits come from `proof/gates/d1.json`, passed in as parsed JSON (`deps.gate`). Only a `pass` result is used; a missing file, `fail` or `skipped` leaves the defaults (signature history, then member offsets; limits in `gate.ts`). A malformed file throws. `endpoints` entries keyed by hostname override the top level for that endpoint.

## Cache

One entry per wallet, `cacheTtlMs` (default 60 s), shared by concurrent callers on the same endpoint, plan, history source and read context. Failed and interrupted member searches are discarded. `refresh: true` replaces the entry.

## Searching later member positions

The automatic run keeps its original budget. The default twenty queries cover the first ten member positions in both layouts. An empty result cannot rule out membership in a later position.

Use the member attempt’s `memberWindow` to show coverage. Each query checks one layout at one rank. `next` is the absolute index of the first unchecked query. Only a contiguous series from zero establishes that both layouts were queried for the first `Math.floor(next / 2)` positions. A partial layout alone cannot establish a whole position.

For an explicit user action, call `discoverMemberPage({ rpc, gate }, wallet, window.next, { signal, onProgress })`. It returns candidate addresses and the new window. Keep prior candidates separately. Each call makes at most twenty filtered queries and respects smaller endpoint budgets. A configured rank ceiling also applies to continuations. When the gate omits it, manual search ends at rank 255. A plan that excludes member offsets cannot run manual pages.

On a `failure`, retain any addresses and retry at `window.next` to complete the interrupted page. A failure before the first candidate can also appear as a `DiscoveryError` on the automatic lookup. Use the original cause for classification only. Never present provider text or credentials to a user. Abort discards the operation. Explicit pages bypass the automatic cache.

Always verify the resulting accounts through the independent read pair and check the current member list. A listing can be stale even during its cache lifetime.

## Live check

`OPENSQUADRON_RPC_URL=<endpoint> node packages/squads/src/discover/live.ts [wallet]` runs discovery on mainnet with reads only. The G-D1 measurements on the hosted plan are not yet recorded, so the defaults apply until `proof/gates/d1.json` exists.
