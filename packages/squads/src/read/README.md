# Squads reads

## Choosing a proposal reader

Use `loadProposals` for a bounded recent page. Use `loadProposalHistory` for totals or decisions
that must survive a truncated or disabled program-account listing.

```ts
const decisions = await loadProposalHistory(rpc, multisig, {
  mode: 'nonterminal',
  minContextSlot: snapshot.slot,
  expectedTransactionIndex: snapshot.transactionIndex,
  signal,
  maxAccountsPerRead: 10,
  concurrency: 3,
});
const detail = await loadProposalHistory(rpc, multisig, { mode: { index: '9007199254740993' } });
```

All modes return verified views in descending index order. The default `'complete'` mode returns
every retained proposal. `'nonterminal'` skips executed, cancelled and rejected proposals.
`{ recent: n }` also includes the newest `n` retained proposals (1–50), skipping closed holes.
Callers still apply their specific rules to drafts, stale votes and approved configuration changes.
`{ index }` looks up exactly one positive decimal u64 and returns an empty list for a verified
absence or a future index. It works beyond the scan ceiling.

Summary modes check every proposal address from the verified transaction index down to 1 using
`readVerified`. Every result needs two distinct RPC hosts, a stable pair and an address, slot and
tagged hash receipt for every key, including absence. Selected payloads use the existing Squads
proposal and transaction decoders. The selected headers must match the earlier reads. Multisig
bytes must match the initial observation in each payload group and at the end of the walk.
The initial slot bounds the headers. The latest header slot bounds the selected payloads.
These are observations across slots. Refresh before acting and perform independent signing checks.

The default inclusive bounds are `maxScan: 10000` possible indexes and `maxViews: 5000` selected
views. Both accept integers from 1 to 10000. Exceeding either throws `ProposalHistoryLimitError`.
Each verified read requests at most `maxAccountsPerRead` keys (3–100, default 100), with at most
40 transactions per group. `concurrency` allows 1–3 paired calls in flight (default 1).
Use the caller's `AbortSignal` to bound elapsed time. Never substitute a short page, a prior
snapshot or an empty list for a failed, interrupted or inconsistent history read.

## Additional proposal context

`loadProposalContext(rpc, view, { minContextSlot, expectedTransactionIndex, commitment, signal })`
reloads the selected multisig, proposal and transaction together with the address
tables named by its stored compact message. Use it for the configuration body or
when a vault message references a table. The result contains the transaction account,
decoded lookup tables and a combined verified read. The initial view must have
receipts for all three canonical addresses. Their hashes and host pair must stay
the same, at or above both the caller's floor and the original receipts. A different
vote, threshold or transaction requires a fresh selection.

The group is bounded at 100 accounts. New table entries require both providers
past the extension slot. If the existing floor cannot guarantee this, one more
identical group is read at the stricter floor and every hash must still match.
An incomplete, invalid, changed or interrupted read throws. This is advisory
context for the reviewed proposal, never a signature or a guarantee of settlement.

## Tables across a batch

`loadVerifiedTables(rpc, parent, addresses, messages, options)` accepts the parent
`VerifiedRead`, an exact subset of account addresses and compact base64 messages.
The batch reader must check the PDA, owner, layout and message of every selected
child first. Pass all addresses used to derive those messages, including the
parent and proposal. A missing, absent or duplicate receipt cannot support a
selected account. The helper rechecks the selected bytes and the union of the
named tables in one paired read, with the same 100-account bound and extension
checks as `loadProposalContext`. The second read, when needed, repeats every key.

Options are `minContextSlot`, `commitment` and `signal`. With no table references
and all selected receipts already at the required slot, the original proof is
returned without an RPC. A higher requested floor forces a fresh paired read.
The result has `lookupTables` and `read`. Interpret the checked child messages
against those tables before showing any decoded actions.

## Squadron and recent page reads

SQ-01 implements the read side of `@opensquadron/squads` against the frozen contracts and `@sqds/multisig` 2.1.4. Import public functions from `@opensquadron/squads`.

```ts
const squadron = await loadSquadron(rpc, multisig, {
  vaultIndexes: [0, 1],
  agentKeys: registeredAgentKeys,
});
const proposals = await loadProposals(rpc, multisig, { limit: 20 });
const older = await loadProposals(rpc, multisig, {
  limit: 20,
  beforeIndex: proposals.at(-1)?.index,
});
```

`loadSquadron` returns a read-path projection. It validates the account owner, discriminator and multisig PDA, reads every spending limit returned by a discriminator-and-multisig program query, and checks the limit PDAs. Query errors propagate: a refused query cannot silently produce an empty allowance list. `slot` is the multisig observation slot; limit observations are required to be at least that slot. This is a lower bound across the reads, not an atomic snapshot.

Vaults have no on-chain directory. The snapshot includes vault 0, indexes explicitly requested by the caller, and indexes referenced by spending limits. Deriving an address does not imply a funded account exists there. Member permissions do not establish identity: members default to `human`; `agentKeys` comes from the caller's registered agents. Spending-limit members remain independent of multisig membership. `remaining` is the stored raw integer balance; it does not forecast a period reset. Native SOL uses `SOL`; wrapped SOL retains its mint address.

`loadProposals` reads the multisig through `Rpc.readVerified`, discovers proposals with a program-account query, and orders them by exact integer index, newest first. If the endpoint refuses that query, the function walks indexes in batches of up to 100. Closed accounts and indexes without proposals leave holes. The walk continues through the stale boundary because approved vault and batch proposals survive it. `maxScan` defaults to 1000 inspected indexes; exhaustion raises an error containing the next `beforeIndex`. It never silently reports complete history from an exhausted walk. Each call returns at most 50 proposals. A query that succeeds with no accounts is an empty result, without a fallback walk. New indexes above the initial multisig observation are deferred until refresh.

Discovery data never supplies the returned proposal content. The multisig, proposal and transaction accounts are read again through two independent endpoints, in groups of at most 81 accounts. Endpoint mismatch is a Stop; the loader checks addresses, minimum slots and SHA-256 receipts for the bytes it decodes. The verified multisig supplies the current threshold, voter count, stale index and time lock. Missing transaction accounts, unexpected discriminators, unrelated multisigs or indexes, and malformed account data raise errors. A proposal closed between discovery and verification is skipped. The caller's `Rpc` must implement endpoint independence and byte comparison as specified by the contract; the loader never substitutes a single-endpoint reader. Before signing, the device must refresh and verify all relevant accounts, including lookup tables, and run the signing and simulation gates.

The on-chain status remains authoritative. `stale` means index less than or equal to `staleTransactionIndex`. `rejectCutoff` is voting members minus threshold plus one, excluding Initiate-only members. An approved proposal's `executableAt` is its approval timestamp plus the current time lock in milliseconds. Stale config proposals have no execution time; stale approved vault and batch proposals retain it. `canExecuteProposal` tests read-path time eligibility only. It does not perform membership, simulation or signing checks.

`actions` and `flags` start empty for the downstream decoder and risk tasks to populate. `innerMessageB64` contains the SDK's compact SmallVec transaction-message encoding, including unresolved lookup references. It is not an outer transaction or an already decoded signing summary. Batch headers have no single inner message. Config actions and raw batch accounts are available through `decodeSquadsAccount`; the function supports every account kind in the frozen `accounts.json` corpus. The deprecated, transient `Executing` variant is decoded losslessly but rejected when mapping to `ProposalView`, which has no corresponding status or timestamp. Negative or unsafe millisecond timestamps likewise fail at the frozen `UnixMs` boundary.

The SDK is consumed as a dependency; no upstream implementation was copied. Status behavior was checked against the pinned local Squads program source at commit `3a39735d`, including `proposal_vote.rs`, `vault_transaction_execute.rs`, `config_transaction_execute.rs` and `state/multisig.rs`. [Squads account reference](https://docs.squads.so/main/development/reference/accounts) describes the account model; the pinned program source settles inclusive staleness at equality.

Run from the repository root:

```sh
python3 packages/squads/src/read/check.py squads-test npm -w @opensquadron/squads test
python3 packages/squads/src/read/check.py root-typecheck npm run typecheck
python3 packages/squads/src/read/check.py mainnet node packages/squads/src/read/smoke.ts /tmp/sq01-mainnet.json
```

The check wrapper prints one summary line with counts, duration, receipt path and SHA-256; full logs stay under `/tmp/sq01-receipts`. Offline tests cover all 30 account vectors and 21 PDA vectors, governance and time-lock boundaries, both proposal-discovery paths, exact indexes beyond JavaScript's integer range, pagination, account validation, endpoint mismatch and receipt validation. Three recorded mainnet captures are replayed without network access.

The explicit smoke script reads three public multisigs using keyless public RPC endpoints. Its adapter has no signing or transaction-send implementation and is outside the package exports. `evidence/mainnet.json` holds the successful live observations, account bytes, hashes, source endpoints and slots. This proves live snapshot reads only. Live proposal discovery and live two-endpoint signing verification remain integration work for SOL-01 and its consumers.
