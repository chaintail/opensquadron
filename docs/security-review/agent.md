# QA-03c: security review of the agent surface

Branch `task/QA-03c` at `8096b63` (main plus the unmerged AGT-02 runner). No source file was changed. Every proof test is in `/tmp/claude-1000/opensquadron-review/qa03c/` and runs offline from the worktree root with `node --test <file>`. Each one fails on this branch and passes once the defect is fixed.

| Id | Severity | File and line | Defect |
|----|----------|---------------|--------|
| AG-1 | High | `packages/agent/src/runner/runner.ts:333` | The agent's options are never checked against the signed policy's `allowedPrograms` or `maxExecutionDiscountBps`, so the agent proposes plans the policy forbids. |
| AG-2 | Medium | `packages/policy/src/signature.ts:215-217` | Any member that is not this server's own agent key can sign the policy, including one that holds Initiate only (no Vote). |
| AG-3 | Medium | `packages/agent/src/runner/rules.ts:256-262` | If the agent's proposal is missing from the on-chain list, the code treats it as closed and unblocks its breach. A rejected proposal whose accounts anyone has closed therefore gets proposed again. |
| AG-4 | Medium | `apps/server/src/routes/agent/router.ts:94` | The rate limit for agent writes is keyed only by socket peer, and behind the tunnel every client has the same peer. So a member of any squadron can stop every other squadron's members from pausing their agent. |
| AG-5 | Low | `apps/server/src/agent-host/keys/service.ts:139` | `signProposal` ignores the `VerifyOptions` the host passes. A fee ceiling set by the caller is not applied, and every step that needs lookup tables or a buffer is refused. |
| AG-6 | Low | `packages/agent/src/runner/runner.ts:86` | The two-endpoint permission check passes no spending limits, so the spending-limit refusal depends on a single endpoint's `getProgramAccounts`. |
| AG-7 | Low | `packages/policy/src/signature.ts:125` | A single signed policy with version 2^53-1 locks the squadron's policy for good. No later version can be stored, and the table refuses update and delete. |
| AG-8 | Low | `apps/server/src/agent-host/keys/service.ts:22` | The default key directory `state/agent-keys` is relative to the working directory and is not git-ignored. When the server runs from a checkout, sealed agent keys land as untracked files in the repository. |

## AG-1 (High): the agent proposes outside its signed policy (allowed programs, execution discount)

Concrete case. Proof: `f-policy-scope.test.ts`, which fails twice:
- The members sign a policy with `allowedPrograms: [<one program>]`, and that program is neither the swap program nor the perps program. `runTools` still returns `swap.runway.sol`, `swap.runway.<thin>`, `swap.singleasset.sol` and `hedge.sol.jupiter.open`. Each of them calls a program outside the list.
- The members sign `maxExecutionDiscountBps: 10`. The runner still offers `swap.runway.sol`, whose liquidity-adjusted proceeds are 36 bps below the CoinGecko mark. On top of that comes the 50 bps slippage floor (`rebalance.ts:121`).

Code path:
1. The runner calls `sizeOptions` with `extras: { agentProposalsToday }` only (`runner.ts:333`).
2. `PolicyInputs.programs` ("programs that a planned or pending transaction calls") and `executionDiscountBps` are never supplied. `evaluate.ts:99` and `evaluate.ts:142` return no evaluation when an input is missing, so neither rule is ever evaluated.
3. Nothing between `chooseOption` (`runner.ts:385`) and `draftProposal` (`runner.ts:398`) checks the chosen option's `plan` against the policy.

The swap floor comes from operator config (`swapSlippageBps`, `options.ts:38`), not from the signed policy. A model, or text injected through market data or token names, can choose any eligible option, so it can choose one of these.

Why the rule is broken: the agent must act only inside the policy the human members signed. Here it creates proposals whose programs and price tolerance the signed policy forbids. The guard cannot catch this, because it checks the transaction's shape, not the policy.

Smallest fix: in `sizeOptions`, evaluate each option before offering it and drop any option that breaches the policy. Set `programs` to the distinct `plan.instructions[].programId`. Set `executionDiscountBps` to the discount of the option's floor (`minBuyAmount` at the quote mark) against the mark value sold, or of the perp limit price against the mark.

## AG-2 (Medium): an Initiate-only member signs the agent's policy

Concrete case. Proof: `f-policy-signer.test.ts`.
- Squadron members: a voter, a proposer bot (Initiate only, not this server's key) and this server's agent key.
- The bot signs version 2 with `maxProposalsPerDay: 100`, `maxPoolImpactBps: 10000` and `maxExecutionDiscountBps: 10000`.
- `checkPolicy` returns `ok: true`.

Code path:
1. `checkPolicy` requires only that `signedBy` is a member (`signature.ts:215`) whose `kind` is `"human"` (`signature.ts:217`).
2. `kind` comes from the local key list, not from the chain. `squadronSnapshot` marks only the `agentKeys` passed to it (`packages/squads/src/read/accounts.ts`), and `withAgentMemberKind` marks only this server's key (`rules.ts:68`).
3. Any other key without Vote (a second agent server, a proposer bot, a member whose Vote was removed) passes as human. The PUT route accepts the policy from any member's session (`router.ts:108`), and the runner re-checks it the same way (`runner.ts:287`).

Why the rule is broken: the policy must be signed by the human members, meaning the people who approve. A key that cannot vote now sets the agent's limits.

Smallest fix: in `checkPolicy`, refuse a signer whose on-chain `vote` is false, with code `SIGNER_IS_AGENT` or a new `SIGNER_CANNOT_VOTE`.

## AG-3 (Medium): a closed rejected proposal unblocks its breach (second proposal for one breach)

Concrete case. Proof: `f-dedupe-closed.test.ts`.
1. Run 1 proposes for breach `runway` at index 5, and the members reject it. While the accounts exist, `computeBlockedBreaches` returns `rejected-episode` (first test passes).
2. Anyone then calls Squads v4 `vault_transaction_accounts_close` for index 5. The IDL (`node_modules/@sqds/multisig/idl/squads_multisig_program.json`, `vaultTransactionAccountsClose`) lists no signer, and the call is allowed for a Rejected proposal when the squadron has a rent collector. The rehearsal and demo squadrons have one (vault 0).
3. Now `loadProposals` no longer returns index 5. At `rules.ts:256-262`, `chain === undefined` with a non-zero index falls through to `continue`, and `runway` is unblocked (second test fails).
4. The next scheduled run or `runNow` proposes the sale the members just rejected, and repeats this up to the daily cap.

The same branch unblocks an open proposal whenever discovery omits it. Discovery is a single-endpoint `getProgramAccounts` (`packages/squads/src/read/load.ts`), and only accounts that are present get a two-endpoint check.

Why the rule is broken: the agent may not propose twice for one breach, and the rejected-episode rule (`rules.ts:161-162`, `rules.ts:269-272`) is meant to suppress exactly this.

Smallest fix: when `chain === undefined` for a `proposed` entry, keep the block unless the run log shows the proposal reached `executed` or `stale` in an earlier run. For `rejected` and `cancelled`, apply the same `rejected-episode` test as for an account that still exists (same policy hash, rule not passed since).

## AG-4 (Medium): one member blocks pausing for every squadron

Concrete case. Proof: `f-pause-ratelimit.test.ts`, with `writeRateMax: 3`.
1. A member of squadron X (the attacker's own 1-of-1) sends three `PATCH /v1/squadrons/X/agent {"duties":["watch"]}`.
2. A member of squadron Y then sends `PATCH /v1/squadrons/Y/agent {"paused":true}` and gets 429. Y's agent keeps running.

Code path:
- `peerOf` is `req.socket.remoteAddress` (`router.ts:94`). The bucket key is `agent:write:<peer>` (`router.ts:110,126,145`) and contains neither the squadron nor the principal.
- `trust proxy` is false (`core/app.ts:43`), and the deployment publishes on `127.0.0.1:27461` behind the Cloudflare tunnel (`apps/server/ops/compose.yml:2,17`). So every request reaches the app from the same peer.
- With the default 30 per window, one signed-in member of any squadron spends the whole server's budget for policy writes, agent creation and pause.

Why the rule is broken: pausing is the members' immediate brake on a server-held key, and anyone with a squadron of their own can disable it.

Smallest fix: key the write bucket by `${multisig}:${principal.address}`, as run-now already is. Never charge a request whose body is `{"paused":true}`.

## AG-5 (Low): the key service drops the guard's evidence and limits

Concrete case. Proof: `f-options-dropped.test.ts`.
1. A proposal transaction carries `SetComputeUnitPrice(1_000_000)`, a priority fee of 403000 lamports.
2. `checkProposalOnly(..., { maxPriorityFeeLamports: 1n })` refuses it with `priorityFeeTooHigh`.
3. `AgentKeyService.signProposal(multisig, prepared, intent, { maxPriorityFeeLamports: 1n })`, called exactly as `host.ts:413` calls it, signs it.

Code path: `signProposal` is declared with three parameters (`service.ts:139`) and calls `signProposalOnly(prepared, signer, intent)` with no options (`service.ts:149`). TypeScript accepts the extra argument at the call site because `AgentKeyServiceLike` declares it optional.

Effects:
- Any `maxPriorityFeeLamports` the host sets is ignored. The agent pays up to the 5_000_000-lamport default per transaction.
- Every plan with lookup tables is refused (`guard.ts:48`). This includes most Jupiter routes, because `draft.ts:104` puts the tables only in options.
- Every buffer step is refused (`verify.ts:512` needs `vaultMessage`, and `verify.ts:439` needs `transactionBuffer`).

The failure is closed (nothing extra is signed), but the evidence the guard was designed to read never reaches it.

Smallest fix: `signProposal(multisig, prepared, intent, options: VerifyOptions = {})`, then pass `options` to `signProposalOnly`.

## AG-6 (Low): the spending-limit refusal does not come from the two-endpoint read

Concrete case. The agent key is named on a `SpendingLimit` account, and the primary endpoint's `getProgramAccounts` response omits that account. The runner starts and keeps running.

Code path:
1. `verifyOnChainAgentPermissions` builds its snapshot with `squadronSnapshot(info, [], [], [agentKey])` (`runner.ts:86`). `rules.ts:50-55` (`AGENT_SPENDING_LIMIT`) therefore never fires on the verified read.
2. The only spending-limit check left is the second `assertInitiateOnlyMember` (`runner.ts:276`, `runner.ts:192`). It runs on `loadSquadron`, which reads the limits with one `rpc.getProgramAccounts` (`packages/squads/src/read/load.ts:16`).

A key on a spending limit can move funds with `spending_limit_use` by itself. The guard still refuses that instruction, so the remaining exposure is the server key itself.

Smallest fix: read the spending limits in `verifyOnChainAgentPermissions` from both endpoints (discover them, then `readVerified` the addresses) and pass them to `squadronSnapshot`.

## AG-7 (Low): one signature freezes the policy permanently

Concrete case. Proof: `f-policy-version-lock.test.ts`.
1. A member signs and stores a policy with `version: 9007199254740991` and `agent.mayPropose: true`. The shape check allows it (`signature.ts:125`).
2. The members' later stopping policy, version 2, is refused with `VERSION_NOT_RISING` (`store.ts:218`). No version can ever be stored again, and the triggers `agent_policies_no_update` and `agent_policies_no_delete` forbid repair.
3. With AG-2, a member without Vote can do this.
4. Pause can be undone by any single member (`router.ts:136`). The only lasting stop left is removing the agent member on chain.

Smallest fix: require `version === previous.version + 1` (or cap the step), both in `checkPolicy` and in `putPolicy`.

## AG-8 (Low): sealed keys can enter the repository

Concrete case:
1. Run `AGENT_KEY_SECRET=<32 bytes> npm -w apps/server start` from a checkout and `POST /v1/squadrons/<m>/agent`.
2. The key is written to `apps/server/state/agent-keys/<m>.json` (`service.ts:22`, `fromEnv` at `service.ts:71`).
3. `git check-ignore apps/server/state/agent-keys/x.json state/agent-keys/x.json` exits 1, because `.gitignore` has no `state/` entry, so `git add -A` commits the sealed key.

The file needs `AGENT_KEY_SECRET` to open. Production sets `AGENT_KEYS_DIR=/var/lib/opensquadron/agent-keys` (`ops/compose.yml:25`, `ops/entrypoint.sh:35`), so only local runs are exposed.

Smallest fix: add `state/` (and `**/state/agent-keys/`) to `.gitignore`.

## Checked and found sound

- Guard (`packages/agent/src/guard/sign.ts`, `packages/txcheck/src/guard.ts`, `verify.ts`):
  - Every instruction is classified from the bytes before any declaration is read.
  - Only ComputeBudget and the five Squads create/buffer instructions pass. A system transfer, a memo program instruction, a vote, an execute or a config instruction next to an allowed one is refused (`guard.ts:71-81`). Any other program is refused at `verify.ts:332`.
  - The fee payer must be the agent (`verify.ts:307`). Creator and rent payer must be the agent (`verify.ts:398`, via `member`). Exactly one signature slot is allowed, and it must be empty (`sign.ts:91-93`).
  - The multisig, index, vault and payload hash come from the agent's own intent. `service.ts:146` refuses an intent for another squadron.
  - The inner message's signers must be the vault or ephemeral PDAs. The fully resolved inner message may not name the Squads program. Lookup tables must be the ones the agent read from two endpoints (`draft.ts:65-79`), or the transaction is refused.
  - The priority fee is bounded. The signature is verified against the agent address before it is placed. Existing tests pass: 30 of 30 in guard, runner and keys.
- Key service:
  - Sealing: AES-256-GCM, HKDF-SHA256 with a 32-byte random salt per record, a 12-byte random IV, and AAD bound to the squadron and address. A swapped or edited record fails as `keyUnreadable`.
  - The secret is at least 32 bytes and held as a `KeyObject`. `toJSON` and the inspect hook are redacted on the secret, the keypair and the service.
  - Seeds are wiped after use. Files are 0600 in a 0700 directory, opened with `O_NOFOLLOW`, checked with `fstat`, and inserted with link-if-absent so an existing key is never overwritten.
  - The pause flag is re-read from disk immediately before signing. No route or record returns key material. `import-key` prints only the address and fixed error codes.
- Runner:
  - The Initiate-only check reads two distinct endpoints at the start of every run, and again before a collision retry. `mask === 1` is required, and Vote or Execute is refused.
  - An attempt is appended before signing. A crash after it leaves the breach blocked and counted against the cap until chain shows `executed` or `stale`. A send-uncertain result is counted and blocked.
  - The daily cap is counted over the UTC day from the append-only log, including unresolved attempts. Runs are serialised per runner, so schedule, run-now and watcher cannot race.
  - The model can only return an offered option id (`acceptChoice`). Its reason is plain text of at most 1000 characters, stored in the record and not sent in the push.
- Audit store: the triggers refuse `UPDATE` and `DELETE` on `agent_audit_events` and `agent_policies`, and the store has no API that rewrites them. Run reads are scoped by squadron and require a member session for that squadron (`requireMember` on `req.params.multisig`).
- Policy: the hash covers the body, and the signed message names the squadron and version. At run time the policy is re-verified against the current members, so a policy signed by a removed member makes the run error instead of propose. A missing policy means no run.
- Routes: every mutating route and both run reads require a session plus on-chain membership of the squadron in the path. `runNow` refuses a paused agent and a missing policy. Errors are mapped to fixed messages.
- MCP confirm flow (`mcp-host/auth/confirm.ts`, `auth/index.ts:274-288`):
  - Codes are random and stored as digests. Each code is bound to the principal, mode, squadron and canonical request, expires within 5 minutes, and is consumed by an atomic `DELETE ... RETURNING` before submission.
  - `write` scope and current membership are checked before consumption, and an active Initiate-only agent after it.

## Not reviewed

- The MCP `submitProposal` service: this branch has no production implementation, and neither the MCP endpoint nor any `submitProposal` is mounted. How a confirmed ChatGPT draft would reach the agent key, and whether it would be bound by the signed policy and the daily cap, could not be traced.
- The schedule and watcher triggers in production: `AgentHost.start` and `handleWatcherEvent` have no caller under `apps/server/src`, so only `runNow` is live, and restart behaviour of a running schedule was reviewed only in the runner.
- The swap planner (`packages/swap`) and venue adapters: whether `plan.actions` truly decodes `plan.instructions`. `swapOption` trusts the planner's `actions`.
- Rendering of the model's `reason` and of run records in the web, Android, iOS and MCP card clients (HTML escaping).
- `core/auth.ts` SIWS session issuance and `core/membership.ts` beyond their use by these routes. `verifyPrepared` was covered only for the agent purposes. `packages/solana` dual-endpoint internals.

COUNTS block=0 high=1 medium=3 low=4

## Fix round 1

Fixed in task `FIX-QA03C`. No reviewer text above was modified. Every proof test was adapted into the owning workspace's offline regression suite alongside new tests for AG-6 and AG-8.

- **AG-1 (High — policy scope on options):**
  - Fix: Added `evaluateOptionPolicy` in `packages/agent/src/tools/options.ts` and `adversePriceDiscountBps` in `packages/agent/src/tools/hedge.ts`. Every swap and hedge option is checked against `allowedPrograms`, `maxExecutionDiscountBps`, `maxPoolImpactBps`, `maxProviderSpreadBps`, `maxLeverage`, and `agent.actions` through `@opensquadron/policy`'s `evaluate()`; swap sales and hedge opens whose execution discount or pool impact breaches the signed policy are refused before invoking the swap planner or venue builder. `AgentRunner` re-checks the chosen option before calling `draftProposal`, records refused options and reasons in `StoredRunEvent.refusedOptions`, and surfaces refused option reasons and breach evaluations in `AgentRunRecord.error` and `AgentRunRecord.evaluations` when all options are refused.
  - Difference from proposed fix: Extended beyond `sizeOptions` to also pre-check before swap/venue builders and re-check in `AgentRunner` before `draftProposal`. Because frozen `packages/contracts/src/agentic/run.ts` has no dedicated `refusedOptions` field on `AgentRunRecord`, refused options are persisted on `StoredRunEvent.refusedOptions` and summarised in `AgentRunRecord.error` + `evaluations`; an additive contract change request is filed for `AgentRunRecord.refusedOptions`.
  - Regression tests: `packages/agent/src/tools/tools.test.ts` (`AG-1: no option calls a program outside the signed allowedPrograms`, `AG-1: no option discounts execution below mark by more than maxExecutionDiscountBps`) and `packages/agent/src/runner/runner.test.ts` (`AG-1: runner refuses options outside signed policy before building anything and records refused reasons`).
- **AG-2 (Medium — voting-member signer and two-endpoint check):**
  - Fix: `checkPolicy` in `packages/policy/src/signature.ts` now refuses any signer whose on-chain `vote` is false with `SIGNER_CANNOT_VOTE` (403) in addition to `SIGNER_IS_AGENT`, and supports `coSignatures` + `requireThreshold: true` (`THRESHOLD_NOT_MET`, 403) counting only distinct valid voting human members. `AgentHost.putPolicy` now reads the multisig via two-endpoint `rpc.readVerified` (with receipt verification), and `AgentRunner` passes the two-endpoint `verifiedSnapshot` to `checkPolicy`.
  - Difference from proposed fix: Enforcing `threshold > 1` by default on `Policy` cannot ship until frozen `packages/contracts/src/agentic/policy.ts` adds multi-signature fields (`Policy` currently holds only singular `signedBy` and `sig`, and unowned `apps/web/src/features/policy/model.test.ts` expects single-signature acceptance on a 2-of-3 snapshot). The threshold counter is implemented and tested behind `coSignatures`/`requireThreshold` in `@opensquadron/policy`, and a contract change request is filed to add `coSignatures` to `Policy`.
  - Regression tests: `packages/policy/test/signature.test.ts` (`AG-2: an Initiate-only member without Vote permission cannot sign the policy`, `AG-2: threshold policy check counts only distinct valid voting human members`), `apps/server/src/agent-host/runner/host.test.ts` (`AG-2: host putPolicy verifies signer Vote permission from two RPC endpoints and refuses Initiate-only or mismatch`), and `packages/agent/src/runner/runner.test.ts` (`AG-2: runner refuses a policy signed by an Initiate-only member (not this server's agent key) via two-endpoint check`).
- **AG-3 (Medium — closed rejected proposal deduplication):**
  - Fix: `computeBlockedBreaches` in `packages/agent/src/runner/rules.ts` no longer unblocks a `proposed` entry missing from `onChainProposals`. It unblocks only when proven `executed` or `stale` (via on-chain state, two-endpoint `staleTransactionIndex`, or `StoredRunEvent.observedProposals` from an earlier run). `AgentRunner` persists observed terminal proposal states in `StoredRunEvent.observedProposals` and directly verifies any tracked proposal omitted from discovery via two-endpoint `readVerified([proposalPda])`: live omitted proposals remain `open-proposal` blocked, while confirmed-closed accounts (`closedIndexes`) apply the `rejected-episode` rule (blocked under the same policy hash until the rule passes or the policy changes).
  - Difference from proposed fix: Added direct two-endpoint PDA verification for tracked proposals missing from discovery so a rejected-and-immediately-closed proposal stays blocked for the episode without permanently bricking the breach key after a policy change or healed rule, while discovery-omitted open proposals are still found and kept blocked.
  - Regression tests: `packages/agent/src/runner/runner.test.ts` (`AG-3: rejected proposal keeps its breach blocked after its accounts are closed or omitted from chain list`, `AG-3: LiteSVM end-to-end — closing a rejected proposal's accounts via vault_transaction_accounts_close does not re-propose`).
- **AG-4 (Medium — write rate-limit isolation and unthrottled pause):**
  - Fix: `apps/server/src/routes/agent/router.ts` now keys `PUT /policy`, `POST /agent`, and `PATCH /agent` write limits by `agent:write:${multisig}:${principal.address}` (from the authenticated session) instead of `req.socket.remoteAddress`, and never charges the write bucket for a pure pause request (`{"paused":true}`).
  - Difference from proposed fix: None.
  - Regression test: `apps/server/src/routes/agent/agent.test.ts` (`AG-4: a member of another squadron cannot exhaust the write bucket or block pausing an agent`).
- **AG-5 (Low — forward `VerifyOptions` in `AgentKeyService.signProposal`):**
  - Fix: `AgentKeyService.signProposal` in `apps/server/src/agent-host/keys/service.ts` now accepts `options: VerifyOptions = {}` and forwards it to `signProposalOnly`.
  - Difference from proposed fix: None.
  - Regression test: `apps/server/src/agent-host/keys/keys.test.ts` (`AG-5: signProposal forwards VerifyOptions (fee ceiling, lookup tables, buffer evidence) to the proposal-only guard`).
- **AG-6 (Low — two-endpoint spending-limit check):**
  - Fix: `verifyOnChainAgentPermissions` in `packages/agent/src/runner/runner.ts` discovers `SpendingLimit` accounts (from both primary `rpc` and optional `secondaryRpc`, wired in `apps/server/src/routes/agent/index.ts` and `AgentHost`), reads `[multisig, ...limitAddresses]` via `rpc.readVerified` with receipt validation, decodes each limit with `spendingLimitView`, and passes them to `squadronSnapshot` before `assertInitiateOnlyMember`.
  - Difference from proposed fix: Added optional `secondaryRpc` discovery union in addition to `readVerified` on discovered addresses so omission of a spending limit by the primary endpoint's `getProgramAccounts` is also caught without modifying frozen `packages/contracts` or unowned `packages/solana`.
  - Regression test: `packages/agent/src/runner/runner.test.ts` (`AG-6: two-endpoint permission check verifies spending limits and catches primary GPA omission via secondaryRpc`).
- **AG-7 (Low — policy version bound and consecutive steps):**
  - Fix: Exported `MAX_POLICY_VERSION = 1_000_000` from `@opensquadron/policy` and enforced it in `policyShapeProblems` and `AgentHostStore.putPolicy`. Both `checkPolicy` (when `previous` is provided: `null` requires version `1`, `{ version }` requires `version + 1`) and `AgentHostStore.putPolicy` require consecutive version increments (`VERSION_NOT_CONSECUTIVE`, 409). `AgentHost.putPolicy` passes `previous: previous ?? null` and maps the version errors.
  - Difference from proposed fix: Kept `previous === undefined` (read/run verification of an already-stored policy) allowing any version `1..MAX_POLICY_VERSION` so reads and runner checks of stored v2+ policies keep working, while write paths pass `previous: previous ?? null` and enforce consecutive increments starting at 1. Contract change request filed to cap `PolicySchema.version` at `MAX_POLICY_VERSION` in frozen `packages/contracts/src/agentic/policy.ts`.
  - Regression tests: `packages/policy/test/signature.test.ts` (`AG-7: policy version is bounded and must advance consecutively on writes`) and `apps/server/src/agent-host/runner/host.test.ts` (`AG-7: members can still replace a policy after an attempt to store MAX_SAFE_INTEGER or skip versions`).
- **AG-8 (Low — git-ignore and in-repo refusal for default agent key dir):**
  - Fix: Added `state/` to `.gitignore` and added `isInsideGitRepo` + `resolveAgentKeysDir` in `apps/server/src/agent-host/keys/service.ts` (used by `AgentKeyService.fromEnv` and `import-key.ts`), refusing with `AgentKeyError("storeInRepo")` when the default key directory would land inside a git checkout or worktree unless `AGENT_KEYS_DIR` (or `--dir`) is explicitly configured.
  - Difference from proposed fix: Added the runtime `storeInRepo` guard on top of the `.gitignore` entry as requested, checking `.git/HEAD` or a `gitdir:` file so stray empty `.git` directories outside real repositories do not cause false positives.
  - Regression test: `apps/server/src/agent-host/keys/keys.test.ts` (`AG-8: default key directory is git-ignored and fromEnv refuses writing inside a git repository unless configured`).

## Second pass

Reviewed at `3ebba61` against `37caced`. No source file was changed. Regression suites run offline with `node --test`: `packages/policy` 78/78, `packages/agent` 81/81, `apps/server` 175/175. Every `AG-*` regression test passes, and no existing test was loosened or deleted (the only removed lines in test files are import lines). The six original proof tests, re-pointed at this worktree, are in `/tmp/claude-1000/opensquadron-review/qa03c-pass2/orig/`, and 7 of their 8 cases pass. The failing case is `f-policy-version-lock`: its precondition (`policyShapeProblems` accepts 2^53-1) is now refused, which is the intended fix. New proofs are in `/tmp/claude-1000/opensquadron-review/qa03c-pass2/`. Each one fails on `3ebba61`.

| Finding | Verdict | What is left |
|---------|---------|--------------|
| AG-1 | Fixed correctly | Nothing. Options are filtered in `sizeOptions` and in the swap and hedge builders, and re-checked at `runner.ts:554` before `draftProposal`. A refusal ends in `recordAdvised`, never in signing. The original proof passes. |
| AG-2 | Fixed partly | A signer without on-chain Vote is refused (two-endpoint snapshot, both in `putPolicy` and in the runner). The squadron threshold is not enforced: `requireThreshold`/`coSignatures` has no caller in `apps/server` or `packages/agent`, so one voting member still sets the agent's limits. See the interim rule below. |
| AG-3 | Fixed for the reported case | A closed rejected proposal above the stale index stays blocked. Next to the fix, `stale` is treated as terminal (AG-9), and an executed-and-closed proposal is treated as rejected (AG-11). |
| AG-4 | Fixed partly | The route bucket is now `${multisig}:${principal}`, a pure pause is not charged, and the key comes from the session, so it cannot be forged. But the app-wide `public` limiter in front of every route is still keyed by the shared tunnel peer, so anyone, without a session, can still make pause answer 429 (AG-12). |
| AG-5 | Fixed correctly | Nothing. `VerifyOptions` reaches `signProposalOnly`. It carries only evidence and a fee ceiling, no switch that relaxes the guard. |
| AG-6 | Fixed correctly | Nothing for the stated case. `secondaryRpc` is wired in production (`routes/agent/index.ts`). If the secondary endpoint's `getProgramAccounts` errors, the run refuses to start (fails closed). |
| AG-7 | Fixed, with a new defect | The 2^53-1 lock is gone. The new cap of 1_000_000 with +1 steps lets one member reach the freeze again by repeated writes (AG-10). |
| AG-8 | Fixed correctly | Nothing. The container is unaffected: `AGENT_KEYS_DIR` is set in `ops/Dockerfile:35`, `ops/compose.yml:25`, and defaulted in `ops/entrypoint.sh:35` when empty. A configured dir is returned before the repository check. No tracked path matches the new `state/` ignore rule. |

### AG-9 (Medium): a stale proposal unblocks its breach, though an approved stale vault proposal can still execute and a rejected one stays rejected

Files: `packages/agent/src/runner/rules.ts:316` (from before the fix), `rules.ts:287` and `rules.ts:303` (added by the fix), and `packages/agent/src/runner/runner.ts:413` (the cross-check skips indexes at or below the stale index).

Proof: `ag9-stale-unblocks.test.ts`, 3 of 3 cases fail.

Case:
1. The agent proposes a sale at index 5. The members approve it, and a time lock is pending.
2. The members execute any config transaction at index 6: add a member, change the threshold, or rotate the agent. `staleTransactionIndex` becomes 6.
3. `proposalStatus` sets `stale: true` for index 5. `rules.ts:316` continues, and the breach is unblocked.
4. The next run proposes a second sale for the same breach while index 5 is still executable. The repository says so itself at `packages/squads/src/close/builders.ts:42`: "An approved vault transaction survives membership changes and may still execute, even if stale."

The same `stale` test comes before the `rejected` test. So after any config change, a rejected proposal stops suppressing its episode, whether its account is still on chain (`rules.ts:316`) or closed (`runner.ts:413` skips the PDA read, then `rules.ts:303` matches `provenStale`). That is the AG-3 case again after a config change.

Smallest fix: treat `stale` as terminal only for `draft` and `active`. Keep `approved`+stale blocked as `open-proposal`, and send `rejected`/`cancelled`+stale to the `rejected-episode` test. In `runner.ts:413`, drop the `> staleTransactionIndex` filter so closed stale indexes still reach the PDA read. At `rules.ts:287` and `rules.ts:303`, use `provenStale` only when the last known status was `draft` or `active`.

### AG-10 (Low): the AG-7 freeze is reachable again through the 1_000_000 cap

Files: `packages/policy/src/signature.ts:97`, `apps/server/src/agent-host/runner/store.ts` (`putPolicy`, `VERSION_OUT_OF_RANGE`).

Proof: `ag10-version-cap.test.ts`. The test drives the real `AgentHostStore` to version 1_000_000 in about 38 s. After that, the members' stopping policy at 1_000_001 is refused by shape, and `agent_policies` refuses update and delete.

Case: one voting member scripts 999_999 signed `PUT /policy` calls. The bucket is 30 per minute per member with the default `AGENT_WRITE_RATE_MAX`, so this takes about 23 days, and `AGENT_WRITE_RATE_MAX` (up to 10_000) shortens it. The member's last policy (for example `mayPropose: true`, 100 per day, a discount limit of 10000 bps) then stays in force permanently. Under AG-2 a single member is enough.

Smallest fix: keep the +1 rule and raise the cap back to `Number.MAX_SAFE_INTEGER - 1`. With consecutive steps that cap cannot be reached. Alternatively, keep the cap and let a policy at the cap be replaced by version 1 of a new series, recorded in its own append-only row.

### AG-11 (Low): an executed proposal closed before the next run blocks the next tranche as a "rejected episode"

Files: `packages/agent/src/runner/runner.ts:424` (`closedIndexes.add`), `runner.ts:444` (only terminal states are recorded), `packages/agent/src/runner/rules.ts:306`.

Proof: `ag11-executed-closed.test.ts`.

Case:
1. Tranche 1 of 3 at index 5 is approved, and a run sees it as `approved`. Nothing is recorded.
2. It executes, and its accounts are closed before the next run: by the members' reclaim flow, or by anyone (`builders.ts:40` allows closing Executed).
3. The PDA read returns null, and index 5 goes into `closedIndexes`. `rules.ts:306` blocks `runway` as `rejected-episode`. The rule cannot pass while the sale is unfinished, so tranches 2 and 3 never come until the members re-sign the policy.

This fails closed: nothing extra is proposed.

Smallest fix: record `approved` in `observedProposals` too. Approved vault proposals cannot be closed (`builders.ts:41-42`), so "closed, and last observed `approved`" means executed: unblock it. Keep `rejected-episode` for closed indexes last seen `draft` or `active`.

### AG-12 (Medium): any client, without a session, can still block pausing the agent (and the whole API) through the shared-peer `public` limiter

File: `apps/server/src/core/app.ts:55` and `app.ts:63`. This code predates the fix, but it is the remaining half of AG-4.

Proof: `ag12-global-limiter.test.ts`. It builds the real `createApp`/`loadConfig` with the default `RATE_LIMIT_MAX` of 120. The baseline pause request is not 429. After 120 unauthenticated `GET /v1/no-such-route`, `PATCH /v1/squadrons/<m>/agent {"paused":true}` answers 429.

Case: `app.use(limit("public", ...))` runs before every route, with key `public:${req.socket.remoteAddress}`. With `trust proxy` false and the tunnel in front of `127.0.0.1:27461`, every user shares that key. Two requests per second from one anonymous client keep pause, policy writes and every other route at 429. The AG-4 regression test mounts the router on a bare `express()`, so it never meets this limiter.

Smallest fix:
- Mount the members' pause route ahead of the `public` limiter. The route already limits per member after authentication.
- Key the `public` bucket by `CF-Connecting-IP`, but only when the socket peer is the tunnel's fixed address. Otherwise keep the peer.

### AG-2 interim rule (no contract change)

What one dishonest voting member can do in a squadron with threshold 2:
- Alone, sign and store the next policy version with `mayPropose: true`, `maxProposalsPerDay: 100`, `maxExecutionDiscountBps` and `maxPoolImpactBps` at 10000, no `allowedPrograms`, hedging allowed, `maxLeverage` raised, and rule limits set so that they breach.
- The agent then proposes, within that policy, sales and perp opens whose floor can be close to zero. The proposals are labelled as inside the signed policy, and each one needs only one more approval, because the dishonest member's own approval already counts.
- The member can also spam up to 100 proposals per day, overwrite the honest members' corrections (a write war of +1 versions), or walk the version to the cap (AG-10).

What limits the damage:
- The agent key is Initiate only, and the guard lets it create a vault transaction and its proposal and nothing else.
- Nothing executes without a second human approval on that member's own device, and the device decodes the proposal itself.
- Any member can pause the agent (apart from AG-12), and removing the agent member on chain stops it permanently.

Recommended interim rule: when the verified `snapshot.threshold > 1`, the runner treats `agent.mayPropose` as false (advise and alert only) unless the stored policy version has at least `threshold` distinct voting-member signatures over the same `(multisig, version, hash)` message.
- Collect them without touching `Policy`: a later `PUT /policy` of the identical body (same version and hash) signed by another member is stored as a row in a server-side append-only `agent_policy_signatures` table, instead of being refused as `VERSION_NOT_RISING`.
- The runner passes those rows to `checkPolicy` as `coSignatures` with `requireThreshold: true`. That code already exists and is tested.
- Until that table exists, the simplest safe form is: refuse to propose for any squadron whose threshold is above 1.

COUNTS2 block=0 high=0 medium=3 low=2

## Fix round 2

Fixed in task `FIX-QA03C2`. No earlier section was modified. AG-2 (interim rule), AG-9, AG-10 and AG-11 are fixed at their cause with offline regression tests in the owning packages; AG-12 (`apps/server/src/core/**`) is handed over below.

- **AG-2 (Medium — interim threshold rule, no contract change):**
  - Fix:
    - Added `checkPolicyThreshold` in `packages/policy/src/signature.ts` (exported from `@opensquadron/policy`), calling `checkPolicy(..., { coSignatures, requireThreshold: true })` and counting only distinct current on-chain voting human members (the agent key, Initiate-only members, removed members, duplicates and invalid signatures never count). Returns a typed discriminated result (`approved` | `waitingForSignatures` | `invalid`) with `threshold`, `validSignatures`, `remainingSignatures`, `signers` and human-readable `message` (`"waiting for 1 more signature"` / `"waiting for N more signatures"`).
    - Added an append-only SQLite table `agent_policy_signatures` keyed by `(multisig, policy_hash, signed_by)` with `BEFORE UPDATE` and `BEFORE DELETE` abort triggers in `apps/server/src/agent-host/runner/store.ts` (`listPolicySignatures`, `addPolicySignature`).
    - Added `POST /v1/squadrons/:multisig/policy/signatures` in `apps/server/src/routes/agent/router.ts` (`AgentHost.addPolicySignature` in `apps/server/src/agent-host/runner/host.ts`), using the same SIWS sign-in and on-chain member middleware (`requireSquadronMember`) and per-member write bucket (`agent:write:${multisig}:${principal.address}`) as `PUT /policy`. Verifies the submitted `{ hash, signedBy, sig }` against the current stored policy hash and a two-endpoint verified multisig snapshot (`readVerified`) before appending. Local route types/schemas (`PolicySignatureSubmission`, `PolicyApprovalResponse`, `AgentPolicyApproval`, `AgentStateView`) are exported from `apps/server/src/routes/agent/index.ts` and `apps/server/src/agent-host/runner/index.ts` without touching frozen `packages/contracts`.
    - Wired `checkPolicyThreshold` into both `AgentRunner` (`packages/agent/src/runner/runner.ts`, reading co-signatures via `policySignatures`) and `AgentHost.#buildView` (`GET` and `PATCH /v1/squadrons/:multisig/agent`, using a two-endpoint verified snapshot so `policyApproval` reports typed `waitingForSignatures` with `remainingSignatures` and `"waiting for N more signature(s)"`, degrading to `unverified` if endpoints disagree). When `threshold > 1` and threshold is not met, the runner still produces its advice record (`status: "advised"` with sized options and evaluations), records the waiting reason in `AgentRunRecord.error`, and proposes nothing.
  - Contract change request: additive fields on frozen `packages/contracts/src/agentic/agent.ts` (`AgentView.policyApproval?: AgentPolicyApproval`) and `packages/contracts/src/agentic/policy.ts` / `openapi-agentic.yaml` (`POST /v1/squadrons/{multisig}/policy/signatures`).
  - Regression tests:
    - `packages/policy/test/signature.test.ts` (`AG-2: checkPolicyThreshold reports waitingForSignatures and ignores agent, non-voter, removed and duplicate signatures`).
    - `packages/agent/src/runner/runner.test.ts` (`AG-2: threshold > 1 runner produces advice record and proposes nothing until threshold distinct voting human members sign`).
    - `apps/server/src/agent-host/runner/host.test.ts` (`AgentHost with real AgentKeyService + SQLite + testkit creates one proposal across three runs and restarts`, verifying `waitingForSignatures`, zero proposals before co-signing, append-only triggers on `agent_policy_signatures`, and proposal creation once threshold is met).
    - `apps/server/src/routes/agent/agent.test.ts` (`AG-2: threshold > 1 reports waitingForSignatures on GET /agent and blocks proposing until second voter signs via POST /policy/signatures`).

- **AG-9 (Medium — stale proposals and multi-proposal breach blocking):**
  - Fix:
    - Updated `packages/agent/src/runner/rules.ts` (`foldEvents`, `trackedProposalIndexes`, `computeBlockedBreaches`) to retain and evaluate every non-aborted proposal/attempt per breach key (not just the latest), so a breach stays blocked while ANY proposal for that breach key is still approvable (`draft`/`active` and not stale) or executable (`approved`, even after a config change makes it stale).
    - Restricted `stale` as terminal exclusively to `draft` and `active` proposals (`chainIsDeadStale` when on chain, or `observedIsDeadStale` when previously observed on chain as `draft`/`active` while `stale: true`). Removed blind `provenStale` unblocking for missing proposals (`rules.ts` former lines 287 and 303) and for `approved`/`rejected`/`cancelled` proposals (`rules.ts` former line 316): `approved`+stale remains blocked as `open-proposal`, and `rejected`/`cancelled`+stale goes to the `rejected-episode` suppression rule.
    - Updated `packages/agent/src/runner/runner.ts` (former line 413) to drop the `BigInt(idx) > BigInt(effectiveSnapshot.staleTransactionIndex)` filter before the two-endpoint PDA cross-check, so tracked proposals at or below `staleTransactionIndex` still reach `readVerified` and record stale `draft`/`active` or terminal observations in `observedProposals`.
  - Regression tests:
    - `packages/agent/src/runner/runner.test.ts` (`AG-9: stale does not unblock an approved vault proposal, a rejected proposal, or a closed stale-index proposal`, incorporating all three cases from `ag9-stale-unblocks.test.ts` plus multi-proposal blocking, and `AG-9: LiteSVM end-to-end — config change making an approved or closed rejected proposal stale keeps the breach blocked`).

- **AG-11 (Low — executed proposal closed before the next run):**
  - Fix:
    - Updated `packages/agent/src/runner/runner.ts` to record `approved` (as well as `executed`, `rejected`, `cancelled` and dead-stale `draft`/`active`) in `StoredRunEvent.observedProposals`, and added optional `executeSignature` verification via `rpc.getSignatureStatuses` (and `secondaryRpc.getSignatureStatuses` when configured), accepting execution only when `err === null` and `confirmationStatus` is `"confirmed"` or `"finalized"` and persisting `{ index, status: "executed", stale, executeSig }` in the append-only audit store (`ObservedProposalState.executeSig`).
    - Updated `computeBlockedBreaches` in `packages/agent/src/runner/rules.ts` to accept `executedIndexes` and treat a confirmed-closed proposal (`closedIndexes`) as executed only when the append-only store observed `executed` or `approved` prior to closure (Squads v4 forbids closing an `Approved` vault transaction and forbids transitioning `Approved` to `Rejected`) or when `executedIndexes` proves a confirmed execute transaction signature. Absence of the account alone never unblocks; omitted (unconfirmed-closed) accounts last observed `approved` still fail closed as `open-proposal`.
  - Regression tests:
    - `packages/agent/src/runner/runner.test.ts` (`AG-11: executed proposal closed before next run unblocks from store observation or confirmed execute signature, never from absence alone`, adapted from `ag11-executed-closed.test.ts`, and `AG-11: LiteSVM end-to-end — tranche 1 executed and closed between runs unblocks tranche 2 via approved observation or confirmed execute signature`).

- **AG-10 (Low — unreachable version cap and per-member daily policy write bound):**
  - Fix & numbers chosen:
    - Raised `MAX_POLICY_VERSION` in `packages/policy/src/signature.ts` from `1_000_000` to `Number.MAX_SAFE_INTEGER - 1` (`9_007_199_254_740_990`, `2^53 - 2`). `Number.MAX_SAFE_INTEGER` (`2^53 - 1`) remains refused by `policyShapeProblems` and `AgentHostStore.putPolicy` (preserving AG-7), while consecutive `+1` increments remain mandatory.
    - Added a durable, atomic per-member UTC-day write bound inside `AgentHostStore.putPolicy` (`apps/server/src/agent-host/runner/store.ts`), keyed by `(multisig, policy.signedBy)` over the append-only `agent_policies` table:
      - Default: `DEFAULT_MAX_POLICY_WRITES_PER_MEMBER_PER_DAY = 20` writes per member per UTC day.
      - Hard configurable ceiling (`AGENT_POLICY_WRITES_PER_DAY_MAX`): `MAX_POLICY_WRITES_PER_MEMBER_PER_DAY_CEILING = 100` writes per member per UTC day.
      - Refusals map to HTTP `429 POLICY_DAILY_WRITE_LIMIT` with `Retry-After` set to seconds until the next UTC day (`apps/server/src/routes/agent/router.ts`).
    - Reasoning: 20 policy writes per member per UTC day gives ample headroom for normal treasury policy edits and incident stops while stopping automated version-write floods and SQLite growth. Because the quota is scoped per `(multisig, signedBy)`, one member exhausting their own daily quota never prevents another voting member from storing a stopping policy on the same UTC day. Under consecutive `+1` steps, reaching `MAX_POLICY_VERSION` (`9_007_199_254_740_990`) takes ~1.23 trillion years for one member at 20 writes/UTC day, ~246.6 billion years at the 100/UTC day ceiling, and ~12.3 billion years even if 20 distinct members each wrote 100 policies every UTC day — making the cap unreachable in practice.
  - Contract change request: note updated cap `Number.MAX_SAFE_INTEGER - 1` if `PolicySchema.version` in frozen `packages/contracts/src/agentic/policy.ts` is later tightened.
  - Regression tests:
    - `packages/policy/test/signature.test.ts` (`AG-10: MAX_POLICY_VERSION is MAX_SAFE_INTEGER - 1 so version 1_000_001 is accepted while MAX_SAFE_INTEGER stays refused`).
    - `apps/server/src/agent-host/runner/host.test.ts` (`AG-10: members can still replace a policy past 1_000_000 and one member is bounded per UTC day without blocking other members`, adapted from `ag10-version-cap.test.ts`).
    - `apps/server/src/routes/agent/agent.test.ts` (`AG-10: PUT /policy enforces per-member daily write limit with 429 and Retry-After without blocking other members`).

- **AG-12 (Medium — hand-over to the `apps/server/src/core/**` owner; not edited here):**
  - Target files and lines:
    - `apps/server/src/core/config.ts` lines 25-50 and 67-80: add optional `TRUSTED_PROXY_PEER` (single IP literal matching the Cloudflare tunnel / local reverse proxy socket peer; reject wildcards and never honor `X-Forwarded-For`).
    - `apps/server/src/core/app.ts` lines 43, 51-63, 64-77 and 82-83.
  - Exact change required:
    1. **Rate-limit key (`apps/server/src/core/app.ts:51-55`)**: keep `app.set("trust proxy", false)` at line 43. Replace `req.socket.remoteAddress ?? "local"` at line 55 with a `clientKey(req)` helper: normalize `peer = req.socket.remoteAddress ?? "local"` (stripping `::ffff:` for IPv4-mapped IPv6); ONLY when `config.trustedProxyPeer` is set and equals `peer`, extract and IP-validate `req.get("cf-connecting-ip")` (using `net.isIP`) as the bucket key; otherwise keep `peer`. Key `public` as `public:${clientKey(req)}`.
    2. **Middleware order (`apps/server/src/core/app.ts:63-77`)**: move CORS + `OPTIONS` preflight (lines 64-75) and `express.json({ limit: "16kb", strict: true })` (line 77) ahead of `limit("public", ...)` (line 63) so browser preflights succeed and the pure-pause body check can inspect `req.body` before `public` runs.
    3. **Keep sign-in and agent pause reachable when the shared address is over its `public` limit (`apps/server/src/core/app.ts:63, 76, 82-83`)**:
       - Exempt **sign-in** (`req.method === "POST" && req.path === "/v1/session"`) from the `public` limiter at line 63. Protect it with its dedicated `session` limiter at line 76 keyed by `session:${clientKey(req)}:${address}` when `req.body?.address` is a valid Solana base58 address (falling back to `session:${clientKey(req)}` for malformed bodies) so neither an unauthenticated flood on other routes nor a flood using an attacker's wallet can block an honest member from signing in to pause.
       - Exempt **pure agent pause** (`req.method === "PATCH" && /^\/v1\/squadrons\/[1-9A-HJ-NP-Za-km-z]{32,44}\/agent\/?$/.test(req.path)` when `req.body` is a plain object with exact keys `["paused"]` and `req.body.paused === true`) from the `public` limiter at line 63. The agent router (`apps/server/src/routes/agent/router.ts:137-161`) already enforces `requireMember` (valid SIWS session + on-chain membership) and already exempts pure pause from `agent:write`.
    4. **Regression test**: move `ag12-global-limiter.test.ts` into `apps/server/src/core/` and extend it to assert that after `RATE_LIMIT_MAX` unauthenticated requests from the shared tunnel peer, BOTH `POST /v1/session` (member sign-in) and `PATCH /v1/squadrons/:multisig/agent {"paused":true}` still bypass 429, and that `CF-Connecting-IP` is honored only when the socket peer matches `TRUSTED_PROXY_PEER`.

## Third pass

Reviewed at `3fedfce` against `7b4feb9`. No source file was changed. Offline test suites run on `3fedfce`: `@opensquadron/policy` 80/80, `@opensquadron/agent` 86/86, `@opensquadron/server` 178/178. Existing 2-of-3 runner tests in `runner.test.ts` were updated only to supply `policySignatures` for the second voter; no existing assertion was weakened. All new/updated proof and verification scripts are in `/tmp/claude-1000/opensquadron-review/qa03c-pass3/`.

Failure check of Fix round 2's new tests against `7b4feb9` (`verify-7b4feb9.test.ts` plus inspection of `7b4feb9` worktree):
- `packages/policy/test/signature.test.ts`: `AG-2: checkPolicyThreshold...` fails on `7b4feb9` because `checkPolicyThreshold` did not exist yet (new API); `AG-10: MAX_POLICY_VERSION...` fails for the right reason (`MAX_POLICY_VERSION` was `1_000_000` and `1_000_001` was refused by shape).
- `packages/agent/src/runner/runner.test.ts`: `AG-2: threshold > 1 runner...` fails on `7b4feb9` for the right reason (1 voter on threshold 2 proposed immediately — as shown by the existing 2-of-3 tests on `7b4feb9`); both `AG-9` tests fail for the right reason (`stale` unblocked `approved`, `rejected`, and missing indexes `<= staleTransactionIndex`); both `AG-11` tests fail for the right reason (`approved` was not recorded in `observedProposals` and `closedIndexes` stayed `rejected-episode`).
- `apps/server/src/agent-host/runner/host.test.ts`: updated `AgentHost` test fails on `7b4feb9` for the right reason (`pollAll` proposed with 1 of 2 signatures and `policyApproval` did not exist); `AG-10` fails for the right reason (`1_000_001` threw `VERSION_OUT_OF_RANGE` and 25 writes in one UTC day succeeded with no daily bound).
- `apps/server/src/routes/agent/agent.test.ts`: `AG-2` route test fails on `7b4feb9` for the right reason (`runNow` proposed on 1 of 2 signatures and `POST /policy/signatures` was 404); `AG-10` route test fails for the right reason (4th `PUT /policy` returned 200 instead of 429).

Pass-2 proof tests re-pointed at `3fedfce` (`pass2-recheck/`): `ag9-stale-unblocks.test.ts` passes 3/3; `ag11-executed-closed.test.ts` still fails (`rejected-episode` when no prior run observed `approved` and `executeSignature` is absent); `ag12-global-limiter.test.ts` still fails (429, handed over and not yet applied).

| Finding | Verdict | What is left |
|---------|---------|--------------|
| AG-2 | Fixed for the proposing rule, with new defects | On `threshold > 1`, the runner enforces `threshold` distinct current on-chain voting human members read from two independent endpoints and proposes nothing until threshold is met (`sound-checks.test.ts` verifies replay, other squadron, casing, removed member, lost Vote, agent/non-member, wrong domain, PUT/POST race, threshold raise/lower, and endpoint mismatch). Two new defects were introduced: one dishonest voter can displace an approved policy via `PUT /policy`, aborting co-signing and firing `policy.breach` alerts from an unapproved policy (AG-16); and `PUT /policy` + `POST /policy/signatures` allow append-only table growth via attacker-owned `1-of-N` multisigs without an agent (AG-17). |
| AG-9 | Fixed for the reported cases | All three `ag9-stale-unblocks` cases pass; `approved`+stale stays `open-proposal`, `rejected`/`cancelled`+stale stays `rejected-episode`, `draft`/`active`+stale unblocks, and the PDA cross-check covers indexes `<= staleTransactionIndex`. Adjacent repeat-proposal defects found in `rules.ts`/`runner.ts`: AG-14 (unresolved `attempt`/`send-uncertain` bricks breach forever), AG-15 (>100 tracked closed proposals hits `SolanaRpc`'s 100-account cap), and closed stale `Active` proposals before next run misclassified as `rejected-episode` (see AG-11). |
| AG-10 | Fixed correctly | `MAX_POLICY_VERSION = Number.MAX_SAFE_INTEGER - 1` with `+1` consecutive steps makes the version-cap freeze unreachable while keeping `MAX_SAFE_INTEGER` refused. The atomic per-`(multisig, policy.signedBy)` UTC-day bound (default 20, ceiling 100) cannot be directly exhausted by another member without the victim's private key (caveat: in a 1-of-2 or 2-of-2 write war on a day Honest1 wrote v1, Attacker2 can match writes until Honest1 hits 20/20 first; and `principal !== signedBy` multiplication on attacker-owned multisigs is tracked as AG-17). |
| AG-11 | Fixed partly, and adds a new defect | Only the slow path (where a run observes `approved` before execution and close) works in production. `executeSignature` has zero production callers (`apps/server/src/routes/agent/index.ts:72-81` never passes it), so `approve + execute + close` between two runs (e.g. `timeLock: 0` or within one 60 s poll) still blocks tranche 2 as `rejected-episode`, and a stale `Active` proposal closed before the next run is likewise misclassified as `rejected-episode` (`ag11-fast-execute-and-stale-close.test.ts`, both cases fail on `3fedfce`). Worse, treating `closed && observed === "approved"` as executed introduced AG-13. |

### AG-13 (Medium): cancelling an Approved proposal and closing its accounts causes the agent to re-propose the cancelled breach

Files: `packages/agent/src/runner/rules.ts:356` and `rules.ts:336` (added by Fix round 2 for AG-11).

Proof: `ag13-cancelled-reproposes.test.ts` (LiteSVM end-to-end with the real Squads v4 program; fails on `3fedfce` with `agent re-proposed index 2 after members cancelled #1`).

Concrete input and sequence:
1. Run 1 proposes vault transaction #1 for breach `runway` under Policy v1.
2. Members approve #1 (`timeLock: 60` or prior to execution); Run 2 observes `Approved` and persists `observedProposals: [{ index: "1", status: "approved", stale: false }]` (`runner.ts:495-501`).
3. Members cancel #1 via Squads v4 `proposal_cancel` (`Approved -> Cancelled`), and anyone closes #1's accounts via permissionless `vault_transaction_accounts_close` (in the proof test, both instructions land in a single atomic transaction so `Cancelled` is never visible on chain between runs).
4. Run 3 sees #1 absent via two-endpoint PDA read (`closedIndexes.add("1")`), reads `observed?.status === "approved"`, and hits `closedSet.has(entry.index) && observed?.status === "approved"` at `rules.ts:356`, returning `null` (unblocked).
5. Run 3 immediately creates proposal #2 for the exact `runway` breach the members just cancelled, repeating up to `maxProposalsPerDay`.

Why the rule is broken: `rules.ts:281-283` assumed an `Approved` vault proposal can only close after `Executed`, overlooking Squads v4's `Approved -> Cancelled -> Closed` path (`packages/squads/src/close/builders.ts:40`). The agent proposes twice for one cancelled breach inside the same policy episode.

Smallest fix: remove `(closedSet.has(entry.index) && observed?.status === "approved")` from `rules.ts:336` and `rules.ts:356`. Unblock a closed proposal as executed only when `observed.status === "executed"` was seen on chain or when a verified two-endpoint transaction lookup confirms a successful `vault_transaction_execute` for `(multisig, index)` (which also resolves the remaining AG-11 fast-path gap).

### AG-14 (Low): an unresolved `attempt` or `send-uncertain` entry permanently bricks its breach key after rejection, cancellation, or account closure

Files: `packages/agent/src/runner/rules.ts:327-341` and `rules.ts:206-217`.

Proof: `ag14-attempt-bricks-breach.test.ts` (fails on `3fedfce`: `breach permanently bricked as interrupted-attempt even after rejection, pass, and Policy v2`).

Concrete input and sequence:
1. Run 1 appends `attempt(breachKey: "runway", index: "5", policyHash: H1)`, sends the transaction (which lands on chain at index 5), and hits a confirmation timeout (`resolution: "send-uncertain"`, `runner.ts:765`) or crashes before `appendRun`.
2. Members reject (or cancel) proposal 5 and optionally close its accounts.
3. Later, the `runway` rule heals (`state: "pass"`) and members sign Policy v2 (`H2`), then a new legitimate `runway` breach occurs.
4. `foldEvents` keeps every `attempt`/`uncertain` entry in `entriesByBreach` (`rules.ts:183,233`), `rules.ts:211` never sets `passedAfter` on `attempt`/`uncertain`, and `rules.ts:327-341` unblocks only on `executed` or dead-stale `draft`/`active`. Both `rejected`/`cancelled` on chain and closed accounts return `interrupted-attempt` forever. Because `agent_audit_events` enforces `BEFORE UPDATE` and `BEFORE DELETE` abort triggers, `runway` can never propose again for the lifetime of the squadron. (The same brick happens when a multi-step buffer draft fails after step 1 at `runner.ts:728` and index 5 is later used by a rejected proposal or never created.)

Smallest fix: in `rules.ts:211`, update `passedAfter` on `attempt`/`uncertain` entries too; in `rules.ts:327-341`, when `chain` (or `observed` with `closedSet`) shows `rejected` or `cancelled`, apply the same `(policyHash, passedAfter)` `rejected-episode` check as for `proposed` entries; and when the transaction PDA at `entry.index` is proven to belong to a different `creator !== agentKey`, treat the attempt as lost collision and unblock it.

### AG-15 (Low): `trackedProposalIndexes` never retires closed historical proposals and breaks `rpc.readVerified` after 100 proposals

Files: `packages/agent/src/runner/rules.ts:152-156,250-261`, `packages/agent/src/runner/runner.ts:442-468`, and `packages/solana/src/client.ts:70`.

Proof: `ag15-tracked-over-100.test.ts` (fails on `3fedfce`: `SolanaRpc.readVerified` throws `Verification supports at most 100 accounts per snapshot` with 101 tracked closed proposals).

Concrete input and sequence:
1. Over a squadron's lifetime, 101 agent proposals end up closed without `observed.status === "executed"` or dead-stale `draft`/`active` (for example, closed `rejected`, closed `cancelled`, or `approved`-then-executed-then-closed proposals, for which `runner.ts:471-504` never writes `status: "executed"` because `executeSignature` is unwired in production).
2. `trackedProposalIndexes` (`rules.ts:250-261`) returns all 101 indexes on every run forever.
3. `runner.ts:448` passes all 101 PDAs in one unchunked `rpc.readVerified(pdas)` call; `SolanaRpc.#signingConfig` (`packages/solana/src/client.ts:70`) rejects `keys.length > 100`.
4. `runner.ts:464` catches and swallows the error, leaving `closedIndexes` empty on every subsequent run forever. Any future closed proposal that was not observed `executed` before closing (including old-policy closed proposals never seen `rejected` before close) falls into `rules.ts:367` (`open-proposal`) and permanently blocks its breach key.

Smallest fix: chunk `rpc.readVerified` in `runner.ts:447-449` to at most 100 addresses per call, and retire proposals from `trackedProposalIndexes` once they are confirmed closed and can no longer block (or once their final status is persisted in `observedProposals`).

### AG-16 (Medium): one dishonest voting member on a `threshold > 1` squadron displaces the quorum-approved policy, aborts co-signing, and triggers breach alerts from an unapproved policy

Files: `apps/server/src/agent-host/runner/host.ts:246-275`, `apps/server/src/agent-host/runner/store.ts:254-261,346-354`, and `packages/agent/src/runner/runner.ts:392-422,519-590`.

Proof: `ag16-single-member-displaces-quorum.test.ts` (LiteSVM 2-of-3 squadron; fails on `3fedfce`: unapproved 1-of-2 policy fired `policy.breach` notification and Mallory's v4 aborted Bob's `POST /policy/signatures` for Alice's v3 with `409 POLICY_HASH_MISMATCH`).

Concrete input and sequence:
1. On a 2-of-3 squadron (Alice, Bob, Mallory), Alice and Bob approve Policy v1 (`minRunwayMonths: 6`; treasury is healthy with 12 months runway).
2. Mallory alone sends `PUT /v1/squadrons/:multisig/policy` with Policy v2 (`minRunwayMonths: 120`, `actions: ["alert"]`), signed only by Mallory.
3. `host.putPolicy` accepts v2 without quorum and `store.getPolicy` (`ORDER BY version DESC LIMIT 1`) immediately replaces v1 with Mallory's unapproved v2:
   - `GET /v1/squadrons/:multisig/policy` serves Mallory's unapproved v2 as the squadron policy;
   - `AgentRunner` stops proposing under Alice+Bob's approved v1 (requiring a fresh 2-of-3 ceremony to restore, unlike a reversible pause) **and** runs `sizeOptions` + `recordAdvised(tools.options, true)` (`runner.ts:588-589`) against Mallory's unapproved rules, pushing `policy.breach` alerts for fake breaches to members;
   - When Alice writes v3 (`PUT /policy`) for Bob to co-sign, Mallory writes v4 (`PUT /policy`), causing Bob's `POST /policy/signatures` for v3 to fail with `409 POLICY_HASH_MISMATCH` (`host.ts:287`, `store.ts:353`), repeatable 20 times per UTC day.

Smallest fix: never emit `policy.breach` alerts (`alertOnBreach = false`) when `policyApproval.state === "waitingForSignatures"` (`runner.ts:589`); keep the highest quorum-approved policy active in `AgentHost` / `AgentRunner` while storing unapproved candidate drafts separately (or allowing `POST /policy/signatures` by candidate `hash` above the active version so one member's draft cannot overwrite an active quorum policy or abort another candidate's co-signing).

### AG-17 (Low): `PUT /policy` and `POST /policy/signatures` permit append-only SQLite table growth from one session via attacker-owned `1-of-N` multisigs without an agent

Files: `apps/server/src/routes/agent/router.ts:111-134`, `apps/server/src/agent-host/runner/host.ts:246-334`, and `apps/server/src/agent-host/runner/store.ts:283-288,329-374`.

Proof: `ag17-signatures-unbounded-growth.test.ts` (LiteSVM 1-of-5 multisig with `keys: null` and `maxPolicyWritesPerMemberPerDay: 2`; fails on `3fedfce`: one signed-in session stored 10 policies and 40 append-only rows in `agent_policy_signatures` on a threshold-1 squadron with no agent).

Concrete input and sequence:
1. An attacker creates a permissionless Squads v4 `1-of-N` multisig on chain controlling all `N` member keys (no agent registered on the server; `host.putPolicy` and `host.addPolicySignature` do not require an agent key to exist).
2. Signing in with one wallet session (`wallets[0]`), the attacker calls `PUT /policy` with policies signed by each of the `N` keys in turn. Because `router.ts:111` does not require `principal.address === policy.signedBy` and `store.ts:284` counts by `policy.signedBy`, one session writes `N * maxPolicyWritesPerMemberPerDay` rows/day into append-only `agent_policies`.
3. For each stored policy, the same session submits the other `N - 1` keys' signatures to `POST /policy/signatures`, which has no daily cap and accepts co-signatures even when `threshold === 1` or already met, appending `N * (N - 1) * maxPolicyWritesPerMemberPerDay` rows/day into append-only `agent_policy_signatures` (at default 20/day and `N = 20`: 400 policies + 7,600 signature rows/day on one multisig, multiplied across multisigs because `agent:write:${multisig}:${principal}` resets per multisig).

Smallest fix: require `principal.address === policy.signedBy` on `PUT /policy` and `principal.address === signedBy` on `POST /policy/signatures` (or enforce the daily write cap on `principal.address`), refuse `POST /policy/signatures` when `threshold === 1` or `validSignatures >= threshold`, and require a registered agent (or a per-principal cross-squadron daily cap) before persisting rows.

### Review of the AG-12 hand-over text (still open; Medium)

Applying the AG-12 hand-over text in "Fix round 2" (`docs/security-review/agent.md:335-345`) as written closes the anonymous-flood-on-other-routes case in `ag12-global-limiter.test.ts` **only when `TRUSTED_PROXY_PEER` matches the real proxy peer and clients have distinct `CF-Connecting-IP` values**, and leaves two lock-out paths open:
1. **Targeted sign-in lock-out via unverified `req.body.address`:** Step 3 keys `POST /v1/session` by `session:${clientKey(req)}:${address}` before Ed25519 signature verification. Whenever `clientKey(req)` is shared — which happens if `TRUSTED_PROXY_PEER` is unset or misconfigured (note `apps/server/ops/compose.yml:17-22` uses Docker bridge networking where `req.socket.remoteAddress` inside the container is the Docker bridge gateway IP, not `127.0.0.1`, and `ops/entrypoint.sh` does not list `TRUSTED_PROXY_PEER`) or when attacker and member share a NAT/mobile egress IP — an unauthenticated attacker can read any member's public key from the on-chain Squads multisig and send `SESSION_RATE_LIMIT_MAX` (10) bogus `POST /v1/session` requests naming that member's address, locking the honest member out of signing in to pause with 429.
2. **Unthrottled RPC flood via pre-auth pause exemption:** Step 3 exempts `PATCH /v1/squadrons/:multisig/agent {"paused":true}` from `public` before `requireMember`. Any attacker with a single valid SIWS session (for their own unrelated wallet) can flood `PATCH /v1/squadrons/<victim>/agent {"paused":true}` with no rate limit; every request passes `authenticate()`, bypasses `public` and `agent:write`, and executes an outbound Solana RPC `getAccountInfo` call (`apps/server/src/core/membership.ts:70`) before returning 403, risking RPC exhaustion (`503 MEMBERSHIP_UNAVAILABLE`) that blocks honest members from pausing. (Also normalize trailing slash on `POST /v1/session/?` in the exemption check.)

Required adjustments before the core owner applies AG-12:
- Do not charge `session:*:<address>` before verifying the SIWS signature (rate-limit invalid/malformed proofs per `clientKey(req)`, and allow a cryptographically valid fresh SIWS proof under a verified-address bucket).
- Only exempt `PATCH .../agent {"paused":true}` from `public` when `Authorization` carries a valid session (`store.session`), and charge a per-session failure bucket when `requireMember` returns 403 so a non-member cannot spam `getAccountInfo` RPC calls.
- Document/wire `TRUSTED_PROXY_PEER` in `apps/server/ops/entrypoint.sh` and `compose.yml` matching the actual container bridge/tunnel peer IP.

COUNTS3 block=0 high=0 medium=3 low=4

## Fix round 3 (packages)

Fixed in task `FIX-QA03C3` (packages scope only; no earlier section was modified and `apps/server/**` was not edited). All four package findings (AG-13, AG-14, AG-15, and the package half of AG-11) are fixed at their cause inside `packages/agent/src/runner/**` with offline regression tests verified to fail before the fix and pass after it.

### Package fixes

- **AG-13 (Medium — cancelling an Approved proposal and closing its accounts must not re-propose):**
  - Fix: Removed the invalid `(closedSet.has(entry.index) && observed?.status === "approved") => unblocked` shortcut from both the `attempt`/`uncertain` and `proposed` branches of `computeBlockedBreaches` in `packages/agent/src/runner/rules.ts`, routing all closed-proposal classification through the new pure helper `classifyClosedProposal`. Because Squads v4 allows `Approved -> proposal_cancel -> Cancelled -> vault_transaction_accounts_close` (even atomically in one transaction), absence of the proposal account after last observing `approved` never proves execution. Closed proposals now block as `rejected-episode` for the policy episode (same `policyHash` and rule not passed since) unless the append-only store previously observed `executed` (or dead-stale `draft`/`active`) or a verified execute signature proves execution. Terminal `rejected` and `cancelled` observations in `observedProposals` are preserved monotonically in `foldEvents` and cannot be overridden. Confirmed-closed proposal indexes (`BigInt(idx) <= BigInt(effectiveSnapshot.transactionIndex)` with `acc === null` from two-endpoint `readVerified`) are persisted in `StoredRunEvent.closedProposals` so subsequent runs continue applying the episode block after the proposal is retired from PDA polling.
  - Numbers chosen: None new beyond the existing episode cool-down (`entry.policyHash === options.policyHash && !entry.passedAfter`).
  - Regression tests (confirmed failing on `3fedfce`, passing after fix):
    - `packages/agent/src/runner/runner.test.ts` (`AG-13: LiteSVM end-to-end — cancelling an Approved proposal and closing its accounts does not re-propose the cancelled breach`, reproducing `ag13-cancelled-reproposes.test.ts` with atomic `[proposalCancel, vaultTransactionAccountsClose]`).
    - `packages/agent/src/runner/runner.test.ts` (`AG-11 & AG-13: classifyClosedProposal and computeBlockedBreaches use verified execute signature or fall back strictly to stored state, never unblocking approved+closed without proof`).

- **AG-11, package half (Low — closed executed vs rejected decision rule and server contract):**
  - Fix: Extracted and exported `classifyClosedProposal` (`packages/agent/src/runner/rules.ts`, re-exported from `@opensquadron/agent` and `@opensquadron/agent/server`), extended `computeBlockedBreaches` to accept `executeSignatures` (alongside `executedIndexes`), and documented the exact server caller contract in JSDoc on both `classifyClosedProposal` (`packages/agent/src/runner/rules.ts`) and `AgentRunnerCommonOptions.executeSignature` (`packages/agent/src/runner/types.ts`). When the caller supplies a verified `executeSignature`, `AgentRunner` checks `SigSchema` validity and verifies `err === null` + `confirmed`/`finalized` via `getSignatureStatuses` on `rpc` and (when configured, with distinct endpoint URL and exact `slot` agreement) `secondaryRpc` before persisting `{ index, status: "executed", stale, executeSig }` in `observedProposals` and unblocking. Already-observed terminal `rejected`/`cancelled` proposals are never overridden even if a signature is passed. When `executeSignature` is omitted or returns `null`, `classifyClosedProposal` falls back strictly to the stored last observed state (`executed` or dead-stale `draft`/`active` unblocks; `approved`, `active`, `draft`, `rejected`, `cancelled`, or unobserved closed stays blocked for the episode). Added `closedAwaitingExecuteSignature` so closed proposals still blocking the active policy episode continue to query `executeSignature` even after PDA polling retires them.
  - Numbers chosen: Exact slot equality (`primary.slot === secondary.slot`) across both endpoints for confirmed execute signatures; zero allowance for unverified absence.
  - Regression tests (confirmed failing on `3fedfce`, passing after fix):
    - `packages/agent/src/runner/runner.test.ts` (`AG-11 & AG-13: classifyClosedProposal and computeBlockedBreaches use verified execute signature or fall back strictly to stored state, never unblocking approved+closed without proof`).
    - `packages/agent/src/runner/runner.test.ts` (`AG-11: LiteSVM end-to-end — tranche 1 executed and closed unblocks tranche 2 via stored executed observation or two-endpoint confirmed execute signature`, including slot-disagreement refusal across `rpc` and `secondaryRpc`).

- **AG-14 (Low — resolving unresolved `attempt` and `send-uncertain` entries without permanent breach bricking):**
  - Fix:
    - Extended `ProposalAttempt` (`packages/agent/src/runner/types.ts`, `store.ts`) with optional `lastValidBlockHeight`, `attemptSlot`, and `createSig`, and extended `StoredRunEvent` with optional `createSig`, `lastValidBlockHeight`, `attemptSlot`, and `attemptResolutions` (`AttemptResolutionSchema`, append-only outcomes `"adopted" | "released-expired" | "released-failed" | "released-collision" | "released-aged-out"`). `AgentRunner` persists `lastValidBlockHeight` and `attemptSlot` on every `attempt` and persists the signed create transaction's `createSig`, `lastValidBlockHeight`, and `attemptSlot` on `send-uncertain` runs.
    - Updated `foldEvents` and `computeBlockedBreaches` (`packages/agent/src/runner/rules.ts`) so `passedAfter` updates on `attempt` and `uncertain` entries as well as `proposed`, lost index collisions (`chain.creator !== agentKey`) unblock immediately, and landed-then-rejected/cancelled/closed attempts follow the `(policyHash, passedAfter)` episode rule instead of returning `interrupted-attempt` forever.
    - Added `checkBlockHeightExpiry` (`packages/agent/src/runner/rules.ts`) and `resolveUnresolvedAttempt` (`packages/agent/src/runner/runner.ts`) to settle unresolved entries on subsequent runs from two distinct endpoints (`rpc` and `secondaryRpc`):
      1. Proposal found on chain at `entry.index`: adopts (`outcome: "adopted"`) if `creator === agentKey` (verified via two-endpoint `readVerifiedChunked` on `transactionPda` in `checkIndexCreator`), or releases (`outcome: "released-collision"`) if `creator !== agentKey`.
      2. Recorded `createSig` checked via `getSignatureStatuses` on both distinct endpoints: both confirmed `err === null` at matching slot -> adopts (`"adopted"`); both confirmed `err !== null` at matching slot -> releases (`"released-failed"`); both `null` -> checks two-endpoint block-height expiry (`getBlockHeight` callback or `getLatestBlockhash` minus `SOLANA_BLOCKHASH_VALIDITY_BLOCKS`) with slot plausibility checks (`blockHeight <= slot`, endpoint slot/height gap `<= 150`, slot within `150` of two-endpoint verified multisig `effectiveSnapshot.slot`, `minSlot >= attemptSlot + 151`, `minBlockHeight > lastValidBlockHeight + 5`) followed by a post-expiry `getSignatureStatuses` re-check on both endpoints to prevent TOCTOU races -> releases (`"released-expired"`). Bare attempts without `createSig` only release by expiry when two-endpoint verified `multisig.transactionIndex < entry.index` holds before and after expiry.
      3. Unknown / pending / single-endpoint / endpoint-disagreement / implausible block-height status: keeps blocked within bounded age and records the exact explanation in `AgentRunRecord.error`.
      4. Bounded age exceeded (`at - entry.at >= maxUnresolvedAttemptAgeMs`, while `onChainProposals !== undefined` and not already observed `rejected`/`cancelled`): releases with `outcome: "released-aged-out"`, `flagged: true` in `StoredRunEvent.attemptResolutions`, and prepends `"Flagged: ..."` to `AgentRunRecord.error`.
  - Numbers chosen:
    - `SOLANA_BLOCKHASH_VALIDITY_BLOCKS = 150`: matches Solana consensus `MAX_PROCESSING_AGE` (`getLatestBlockhash` returns `currentBlockHeight + 150`).
    - `EXPIRY_BLOCK_HEIGHT_MARGIN = 5`: 5-block (~2 s) confirmation margin past `lastValidBlockHeight` across both endpoints (matching `packages/swap/live/run.ts`).
    - `MAX_ENDPOINT_SLOT_GAP = 150`: matches `MAX_SLOT_GAP = 150` in `packages/solana/src/clock.ts` for cross-endpoint slot/height agreement and alignment with the two-endpoint verified multisig slot.
    - `MIN_EXPIRY_SLOT_ADVANCE = 151`: prevents a spoofed low `lastValidBlockHeight` at draft time from triggering premature release before a valid blockhash's minimum 151-slot lifetime has elapsed.
    - `DEFAULT_MAX_UNRESOLVED_ATTEMPT_AGE_MS = 900_000` (15 minutes; configurable bounds `60_000` to `86_400_000` ms): exceeds Solana's ~60-90 s blockhash lifetime by ~10x so no live transaction can still be in flight, while bounding operator recovery time when RPC confirmation data is permanently unavailable.
  - Regression tests (confirmed failing on `3fedfce`, passing after fix):
    - `packages/agent/src/runner/runner.test.ts` (`AG-14: send-uncertain/attempt entries do not permanently brick a breach after rejection, close, pass+Policy v2, or lost collision`, reproducing `ag14-attempt-bricks-breach.test.ts` plus lost collision and `checkBlockHeightExpiry` plausibility invariants).
    - `packages/agent/src/runner/runner.test.ts` (`AG-14: LiteSVM end-to-end — two-endpoint signature resolution (landed adopts, plausible expiry releases, unknown/implausible stays blocked & logged, bounded age releases & flags)`).

- **AG-15 (Low — retire closed/terminal proposals in `trackedProposalIndexes` and chunk `readVerified`):**
  - Fix:
    - Updated `trackedProposalIndexes` (`packages/agent/src/runner/rules.ts`) to retire proposals proven terminal in `observedProposals` (`executed`, `rejected`, `cancelled`, dead-stale `draft`/`active`), proposals confirmed permanently closed in `StoredRunEvent.closedProposals` (where `BigInt(idx) <= BigInt(effectiveSnapshot.transactionIndex)` and two-endpoint PDA read returned `null`), and attempts settled as released in `attemptResolutions`.
    - Added and exported `readVerifiedChunked` (`packages/agent/src/runner/runner.ts`) chunking all `rpc.readVerified` calls to at most `MAX_VERIFIED_READ_ACCOUNTS` accounts per snapshot, wired into both Step 3 missing-proposal PDA verification (`<= 100` per chunk) and `verifyOnChainAgentPermissions` spending-limit verification (`[multisig, ...limitChunk]` with `<= 99` limits = `<= 100` per chunk).
  - Numbers chosen:
    - `MAX_VERIFIED_READ_ACCOUNTS = 100`: matches `SolanaRpc.#signingConfig` (`packages/solana/src/client.ts:70`) and Solana RPC `getMultipleAccounts`'s 100-account cap.
  - Regression test (confirmed failing on `3fedfce`, passing after fix):
    - `packages/agent/src/runner/runner.test.ts` (`AG-15: trackedProposalIndexes retires closed and terminal historical proposals, and readVerified is chunked to <= 100 accounts`, verifying 105 historical proposals chunk `[100, 5]` against a 100-account-capped `readVerified`, persist `closedProposals`, and retire to `[]` with zero proposal-PDA reads on the next run).

- **Package-side hygiene note for AG-16:** `packages/agent/src/runner/runner.ts` (`recordAdvised`, lines 571/585/589 previously) now gates `policy.breach` notifications on `policyApproval.state === "approved"` so an unapproved policy waiting for co-signatures never emits breach alerts from `AgentRunner` (verified in `AG-2: threshold > 1 runner produces advice record and proposes nothing until threshold distinct voting human members sign`).

### Server hand-over (not edited here; apply in the server job)

- **AG-16 (Medium — single dishonest member displacing quorum-approved policy and aborting co-signing):**
  - `apps/server/src/agent-host/runner/store.ts` (`AgentHostStore` schema, `getPolicy`, `putPolicy`, `addPolicySignature`, `listPolicySignatures`):
    - Keep the highest quorum-approved policy active rather than unconditionally serving `ORDER BY version DESC LIMIT 1` as the active policy on `threshold > 1` squadrons. Store unapproved candidate policies (or track a candidate table / status alongside append-only `agent_policies`) keyed by `(multisig, hash)` above the active version so a single member's `PUT /policy` cannot overwrite an active quorum-approved policy or invalidate another member's pending candidate.
    - Change `addPolicySignature` (`store.ts:346-354`) to look up the target policy row by `(multisig, policy_hash)` (among unapproved candidates at version > active approved version, or the active version while still gathering signatures) instead of comparing only against `ORDER BY version DESC LIMIT 1`, so one member writing a competing candidate never aborts another candidate's `POST /policy/signatures` with `409 POLICY_HASH_MISMATCH`.
    - Once a candidate reaches `threshold` distinct current voting human member signatures, promote it as the active quorum policy (preserving append-only history and monotonic version ordering).
  - `apps/server/src/agent-host/runner/host.ts` (`getPolicy`, `putPolicy`, `addPolicySignature`, `#runnerFor`, `#buildView`):
    - Have `getPolicy(multisig)` and `#runnerFor`'s `policy: () => ...` callback return the highest quorum-approved policy when one exists (falling back to the pending candidate only when no policy has ever reached quorum yet, in which case `AgentRunner` advises without proposing and — with this round's package change — emits zero `policy.breach` alerts).
    - Expose any pending candidate's `waitingForSignatures` status cleanly in `#buildView` (`policyApproval`) without replacing the active approved policy used by `GET /policy` and `AgentRunner`.
    - Check: adapt `ag16-single-member-displaces-quorum.test.ts` into `apps/server/src/agent-host/runner/host.test.ts` asserting 0 `policy.breach` alerts, active policy remains v1, and Bob's `POST /policy/signatures` for Alice's v3 succeeds after Mallory submits v4.

- **AG-17 (Low — append-only SQLite growth on `PUT /policy` and `POST /policy/signatures` via `1-of-N` agentless multisigs):**
  - `apps/server/src/routes/agent/router.ts` (`PUT /squadrons/:multisig/policy` at line 111, `POST /squadrons/:multisig/policy/signatures` at line 128):
    - Require `principal.address === req.body?.signedBy` on BOTH `PUT /policy` and `POST /policy/signatures` (refuse with `403 SIGNER_SESSION_MISMATCH` before calling `host.putPolicy` / `host.addPolicySignature`), and pass `principal.address` to the host so daily quotas are enforced on the authenticated principal, not spoofable across N controlled member keys in one session.
  - `apps/server/src/agent-host/runner/host.ts` (`putPolicy` at line 246, `addPolicySignature` at line 277):
    - In `addPolicySignature`: after reading the verified two-endpoint snapshot, refuse with `409 THRESHOLD_ALREADY_MET` when `snapshot.threshold <= 1` or when current valid voting signatures on `(multisig, hash)` are already `>= snapshot.threshold` (never append unnecessary co-signature rows).
    - Require a registered agent key on this server (`this.#safeGetKey(multisig) !== null`, else `404 AGENT_NOT_FOUND` / `503 AGENT_UNAVAILABLE`) OR enforce a global cross-squadron per-principal UTC-day write cap on both `agent_policies` and `agent_policy_signatures` so an attacker cannot multiply append-only rows across permissionless agentless `1-of-N` multisigs.
  - `apps/server/src/agent-host/runner/store.ts` (`putPolicy` at line 283, `addPolicySignature` at line 329):
    - Enforce the atomic UTC-day cap per `(principal)` (both per-squadron and cross-squadron) inside `BEGIN IMMEDIATE` on `putPolicy` and add a matching daily cap on `addPolicySignature`.
    - Check: adapt `ag17-signatures-unbounded-growth.test.ts` into `apps/server/src/routes/agent/agent.test.ts`.

- **AG-11, production caller (Low — wiring verified `executeSignature` in the server):**
  - `apps/server/src/routes/agent/index.ts` (`createRouter`, lines 72-81) and `apps/server/src/agent-host/runner/host.ts` (`AgentHostOptions.executeSignature`, `#runnerFor` line 611):
    - Wire a production `executeSignature: (multisig, index) => Promise<Sig | null>` callback into `createAgentHost` (backed by both `core.config.rpcUrl` and `secondary` RPC URLs, or a dedicated verified execute-signature lookup helper in `apps/server/src/agent-host/runner/`).
    - Exact check the callback MUST perform before returning a signature (matching `classifyClosedProposal` and `AgentRunnerCommonOptions.executeSignature`):
      1. Query `getSignaturesForAddress(proposalPda(multisig, index), { limit: 20, commitment: "confirmed" })` (or read confirmed signatures stored by the server's execute/watcher flow) and fetch each candidate transaction (`getTransaction(..., { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "confirmed" })`) from **both** independent endpoints, requiring `meta.err === null` and matching `slot`.
      2. Parse the transaction bytes with `@opensquadron/txcheck` (`parseTransaction` + `squadsInstructionName`) and confirm an instruction calls `SQUADS_PROGRAM_ID` with discriminator `vault_transaction_execute` whose resolved accounts match `multisig`, `proposalPda(multisig, index)`, and `transactionPda(multisig, index)` (and resolve any lookup tables via two-endpoint `readVerified` if the execute tx uses ALTs).
      3. Never return a signature for `proposal_cancel`, `proposal_reject`, or `vault_transaction_accounts_close`; return `null` whenever no verified `vault_transaction_execute` is found.
    - Check: add an end-to-end test in `apps/server/src/routes/agent/agent.test.ts` or `host.test.ts` covering `ag11-fast-execute-and-stale-close.test.ts` Case A (`approve + execute + close` between two runs unblocks tranche 2) and confirming a `cancel + close` signature returns `null` and stays blocked.

- **AG-12 (Medium — shared-peer `public` limiter blocking sign-in and agent pause, incorporating Pass 3 review adjustments):**
  - `apps/server/src/core/config.ts` (`environment` lines 25-50, `loadConfig` lines 67-80), `apps/server/ops/compose.yml` (lines 21-26), and `apps/server/ops/entrypoint.sh` (lines 12-25):
    - Add optional `TRUSTED_PROXY_PEER` (validated single IP literal via `net.isIP`, rejecting wildcards/CIDRs; never trust `X-Forwarded-For`), include `TRUSTED_PROXY_PEER` in `entrypoint.sh`'s blank-unset list, and document/pass it in `compose.yml` matching the actual container bridge/tunnel peer IP.
  - `apps/server/src/core/app.ts` (`createApp`, lines 43, 51-83) and `apps/server/src/core/auth.ts` (`exchange`, `requireMember`):
    - Keep `app.set("trust proxy", false)`. Add `clientKey(req)` normalizing `req.socket.remoteAddress ?? "local"` (stripping `::ffff:`): honor IP-validated `req.get("cf-connecting-ip")` ONLY when `config.trustedProxyPeer` is configured and equals the normalized socket peer; otherwise keep `peer`.
    - Move CORS + `OPTIONS` preflight (lines 64-75) and `express.json({ limit: "16kb", strict: true })` (line 77) ahead of `limit("public", ...)` (line 63).
    - **Sign-in exemption (`POST /v1/session/?` — normalize trailing slash) without targeted lock-out**: exempt `POST /v1/session` (with optional trailing `/`) from `public`. Do **not** charge `session:${clientKey(req)}:${req.body.address}` before Ed25519 SIWS proof verification (which would let an unauthenticated attacker lock out any member's public key). Instead, verify the SIWS Ed25519 signature + freshness first inside `POST /v1/session` (or split pre-verify invalid-proof rate limiting on `session:invalid:${clientKey(req)}` from post-verify per-address limiting on `session:ok:${verifiedAddress}`), so an attacker sending bogus proofs for a victim's wallet never consumes the victim's verified sign-in budget.
    - **Pure pause exemption (`PATCH /v1/squadrons/:multisig/agent/?` with exact body `{"paused":true}`) without unthrottled RPC flood**: exempt pure pause from `public` ONLY when `req.get("authorization")` resolves to a valid non-expired session via `store.session(token, now())`. Charge a per-session failure bucket (e.g. `pause:denied:${session.address}`) when `requireMember` returns `403 NOT_A_MEMBER` (and block further bypass once that failure bucket is exhausted) so an unrelated wallet with a valid session cannot spam outbound `getAccountInfo` RPC calls against victim squadrons.
    - Check: move `ag12-global-limiter.test.ts` into `apps/server/src/core/` and assert: (1) after `RATE_LIMIT_MAX` unauthenticated requests on other routes, both `POST /v1/session` (valid SIWS proof) and authenticated `PATCH .../agent {"paused":true}` succeed; (2) `SESSION_RATE_LIMIT_MAX` forged `POST /v1/session` requests naming a member's address do NOT lock out that member's valid SIWS proof; (3) an unrelated valid session spamming `PATCH /v1/squadrons/<victim>/agent {"paused":true}` is rate-limited on 403s; (4) `CF-Connecting-IP` is ignored unless the socket peer equals `TRUSTED_PROXY_PEER`.

## Fix round 3 (server wiring)

Fixed in task `SRV-WIRE`. No earlier section was modified. AG-12 is closed in `apps/server/src/core/config.ts` and `apps/server/src/core/app.ts` alongside the server-side wiring of the single agent host, auditor duty (AGT-05), briefing duty (AGT-06) and watcher/schedule triggers.

- **AG-12 (Medium — server-wide limiter behind tunnel peer):**
  - Fix:
    - Added optional `TRUSTED_PROXY_PEER` in `apps/server/src/core/config.ts` (validated as a single IP literal via `node:net` `isIP`, normalizing IPv4-mapped IPv6 `::ffff:` and rejecting wildcards, CIDRs, hostnames and lists). `app.set("trust proxy", false)` stays unchanged and `X-Forwarded-For` is never honored.
    - Updated `apps/server/src/core/app.ts` so `clientKey(req)` uses IP-validated `CF-Connecting-IP` only when `TRUSTED_PROXY_PEER` is configured and equals the normalized socket peer, falling back to the socket peer otherwise. Authenticated requests carrying a valid SQLite SIWS session are keyed by `public:session:<address>` instead of the shared anonymous peer bucket.
    - Moved CORS + `OPTIONS` preflight and `/v1`-scoped `express.json({ limit: "16kb", strict: true })` ahead of the global `public` limiter (preserving raw request streams for `/oauth/*` and `/mcp`'s own JSON parser).
    - Exempted `POST /v1/session` from `public` under its dedicated per-wallet `session:<clientKey>:<address>` limiter (fallback `session:<clientKey>` for malformed bodies), and exempted pure `PATCH /v1/squadrons/:multisig/agent {"paused":true}` from `public` under per-session-per-squadron `agent:pause:<multisig>:<address>` (or `agent:pause-unauth:<clientKey>:<multisig>` before authentication), so an unauthenticated flood from the shared tunnel peer can never block sign-in or pausing an agent.
  - Regression tests:
    - `apps/server/src/core/ag12-global-limiter.test.ts` (`AG-12: an unauthenticated flood from the shared tunnel peer cannot block sign-in or pausing the agent`, `AG-12: CF-Connecting-IP is honored only when socket peer matches TRUSTED_PROXY_PEER and X-Forwarded-For is never honored`).


## Fix round 4 (server)

Fixed in task `FIX-QA03C4`. No earlier section was modified. First restored a green root test tree by updating the threshold-2 fixture in `packages/agent/src/briefing/briefing.test.ts` to supply `human2`'s co-signature in `policySignatures` (without weakening the threshold rule), then fixed AG-16, AG-17, the AG-11 server caller, the remaining Pass 3 AG-12 gaps, and `apps/server/ops/entrypoint.sh`.

- **AG-16 (Medium — separate active quorum policy from single pending proposal):**
  - Rule chosen: Keep two separate stores in `apps/server/src/agent-host/runner/store.ts`: append-only `agent_policies` + `agent_policy_signatures` (immutable via `BEFORE UPDATE`/`BEFORE DELETE` abort triggers) hold ONLY **ACTIVE** policies that reached `threshold` distinct current on-chain voting human member signatures; mutable `agent_pending_policies` (`PRIMARY KEY(multisig)`) + `agent_pending_policy_signatures` hold at most ONE **PENDING** proposal per squadron at version `(active?.version ?? 0) + 1`. A new `PUT /policy` replaces an existing pending proposal only when `canReplacePendingPolicy` (`packages/policy/src/signature.ts`) permits it: (1) the existing pending proposal expired (`DEFAULT_PENDING_POLICY_TTL_MS = 86_400_000` ms = 24 hours), (2) its version is stale or it has 0 remaining valid voting signers on chain, (3) the incoming proposal carries strictly more distinct valid voting human signatures (via optional `coSignatures` on `PUT /policy`, defeating single-member squatting immediately), or (4) the original author revises their own un-cosigned draft while `validSignatures === 1` (bounded by daily write quotas; once another voter co-signs, even the author cannot wipe it with 1 signature). Why: a single dishonest member cannot displace an approved policy or abort another member's co-signing, while honest members can revise un-cosigned drafts, supersede a squat immediately with >= 2 signatures, or replace abandoned drafts after expiry. `AgentHost` (`apps/server/src/agent-host/runner/host.ts`) serves the active policy to `GET /policy`, the runner, the proposal auditor (`getActivePolicy`), briefings (`getActivePolicy`), and breach alerts (falling back to an initial pending policy only in the runner before any policy has ever reached quorum, where `AgentRunner` advises with 0 proposals and 0 breach alerts). Alerts (`policy.breach`, `agent.proposal`, and `audit.verdict` when a policy exists), `GET`/`PATCH /v1/squadrons/:multisig/agent` (`policyApproval`, `pendingPolicyApproval`, `policySummary`), and `GET /v1/squadrons/:multisig/policy/pending` report both the active version and the pending version with remaining signatures needed.
  - Regression tests:
    - `packages/policy/test/signature.test.ts` (`AG-16: canReplacePendingPolicy stops another member from aborting co-signing while allowing author revision, expiry, or higher signature count`).
    - `apps/server/src/agent-host/runner/host.test.ts` (`AG-16: one dishonest member on threshold > 1 cannot displace active quorum policy, fire fake breach alerts, or abort co-signing`, adapted from `ag16-single-member-displaces-quorum.test.ts` and verifying runner, auditor, breach alert body, squatting override, co-signing protection, and expiry).
    - `apps/server/src/routes/agent/agent.test.ts` (`AG-16: HTTP routes separate active and pending policies and report both on GET /agent and GET /policy/pending`).

- **AG-17 (Low — member-bound, daily-bounded policy/signature writes and pending pruning):**
  - Rule chosen: `PUT /v1/squadrons/:multisig/policy` and `POST /v1/squadrons/:multisig/policy/signatures` require a signed-in current on-chain member (`requireSquadronMember`) and enforce `principal.address === signedBy` (`403 SIGNER_SESSION_MISMATCH`, while preserving `403 SIGNER_IS_AGENT` for the agent key). `POST /policy/signatures` and inline `coSignatures` refuse `threshold <= 1` and already-active hashes (`409 THRESHOLD_ALREADY_MET`), keeping `agent_policy_signatures` at 0 rows on threshold-1 squadrons. Atomic UTC-day counters in `agent_policy_daily_writes` bound BOTH policy writes and signature writes per `(multisig, member)` (default 20, ceiling 100), per session/principal across all squadrons (default 40, ceiling 200), and per squadron across all members (default 60, ceiling 300), returning `429` with `Retry-After`. Retention/pruning rule: superseded pending policy rows and their pending signatures are deleted immediately upon replacement or promotion, expired pending rows (`expires_at <= now`) and orphaned pending signatures are pruned on writes, and daily counter rows older than 1 prior UTC day are pruned; append-only `agent_policies` and `agent_policy_signatures` keep their abort triggers untouched for active policies.
  - Regression test:
    - `apps/server/src/routes/agent/agent.test.ts` (`AG-17: single signed-in session and 1-of-N attacker multisig are bounded per session and per squadron per day and cannot stuff agent_policy_signatures`, adapted from `ag17-signatures-unbounded-growth.test.ts` plus cross-squadron session cap, per-squadron cap, threshold-3 pending pruning, and daily signature write limit).

- **AG-11, server caller (Low — two-endpoint verified `executeSignature` lookup):**
  - Rule chosen: Added `createVerifiedExecuteSignatureLookup` and pure `verifyVaultExecuteTransaction` (`apps/server/src/agent-host/runner/execute-signature.ts`), wired by default in `apps/server/src/core/agent.ts` (`createServerAgentHost`). Fails closed to `null` unless two distinct RPC endpoints return a confirmed transaction touching `proposalPda(multisig, index)` (`getSignaturesForAddress` limit 20, `getTransaction` base64 v0) with `meta.err === null`, exact `slot` agreement, byte-for-byte identical wire bytes, matching `signatures[0]`, canonical `@opensquadron/txcheck` `parseTransaction` decode, two-endpoint `readVerified` ALT resolution when lookup tables are present, and an 8-byte Squads `vault_transaction_execute` instruction whose accounts match `(multisig, proposalPda(multisig, index), transactionPda(multisig, index))` with a signing `member` account. Never returns a signature for cancel, reject, or account-close instructions; `AgentRunner` combines the verified signature with persisted `observedProposals` (last observed state) in `classifyClosedProposal`.
  - Regression tests:
    - `apps/server/src/agent-host/runner/host.test.ts` (`AG-11: two-endpoint verified executeSignature unblocks fast approve+execute+close while refusing cancel+close, reject+close, slot mismatch, and single endpoint`, covering `ag11-fast-execute-and-stale-close.test.ts` Case A plus ALT verification).
    - `apps/server/src/core/agent.test.ts` (`AG-11: createServerAgentHost wires two-endpoint executeSignature by default so approve+execute+close between runs unblocks tranche 2`).

- **AG-12 Pass 3 review gaps (Medium — post-verify sign-in rate limit and session-gated pause) & `ops/entrypoint.sh`:**
  - Rule chosen: Split `Auth.verifyProof` and `Auth.issueVerifiedSession` (`apps/server/src/core/auth.ts`) and added read-only `Store.hasNonce` and `Store.rateLimitStatus` (`apps/server/src/core/store.ts`). `POST /v1/session` (including `/v1/session/`) verifies Ed25519 SIWS proof and freshness before charging any per-wallet bucket: malformed, invalid, or replayed proofs charge `session:invalid:<clientKey>` and never consume a member's verified bucket; fresh valid proofs charge `session:ok:<verifiedAddress>`, closing targeted public-key sign-in lock-out. Pure pause exemption (`PATCH /v1/squadrons/:multisig/agent/?` with exact body `{"paused":true}`) in `apps/server/src/core/app.ts` now applies ONLY when `Authorization` carries a valid non-expired session in SQLite; `Auth.requireMember` invokes `onMembershipDenied` on `403 NOT_A_MEMBER` to charge `pause:denied:<sessionAddress>`, blocking further non-member pause spam with `429` before any outbound `getAccountInfo` RPC call runs. Confirmed `CF-Connecting-IP` is honored only when the normalized socket peer matches `TRUSTED_PROXY_PEER`, `trust proxy` remains `false`, and `X-Forwarded-For` is ignored. Added `TRUSTED_PROXY_PEER`, `AGENT_BRIEFINGS_DIR`, and `AGENT_BRIEFING_INTERVAL_MS` to `apps/server/ops/entrypoint.sh`'s blank-unset loop.
  - Regression tests:
    - `apps/server/src/core/ag12-global-limiter.test.ts` (`AG-12: an unauthenticated flood from the shared tunnel peer cannot block sign-in or pausing the agent`, `AG-12: CF-Connecting-IP is honored only when socket peer matches TRUSTED_PROXY_PEER and X-Forwarded-For is never honored`).
    - `apps/server/ops/ops.test.ts` (`entrypoint.sh strips blank server.env entries so loadConfig defaults apply safely`).

- **Contract change requests (frozen `packages/contracts`):**
  - Additive route schemas/types currently declared locally in `apps/server/src/agent-host/runner/host.ts` and exported from `apps/server/src/routes/agent/index.ts`: `GET /v1/squadrons/{multisig}/policy/pending` (`PendingPolicyStateResponse`), optional `coSignatures?: PolicySignature[]` on `PUT /v1/squadrons/{multisig}/policy`, and `pendingPolicyApproval` + `policySummary` on `AgentView` (`AgentStateView`).

## Final pass (rounds 3 and 4)

Reviewed at `33cb021` (branch `task/FIX-QA03C4`) against `3fedfce`, limited to `c96a546` (server wiring), `ffc1447` (package fix round 3) and `33cb021` (server fix round 4); the rest of `git diff 3fedfce 33cb021` is merged unrelated work. No source file was changed. Offline suites on `33cb021`: `@opensquadron/policy` 81/81, `@opensquadron/agent` 113/113, `@opensquadron/server` 201/201. Proofs and logs: `/tmp/claude-1000/opensquadron-review/qa03c-final/` (`final-host.test.ts`, `final-app.test.ts`, `final-deploy.test.ts`; every test there fails on `33cb021` for the reason stated below; `pass3-recheck/` re-points the third-pass proofs; `at-44d2ed4/` runs the round-4 tests against the pre-round-4 server).

Test check (item 8):
- Third-pass proofs re-pointed at `33cb021`: `ag13-cancelled-reproposes`, `ag14-attempt-bricks-breach`, `ag17-signatures-unbounded-growth` now pass (all three failed on `3fedfce`). `ag15-tracked-over-100` still fails, but it calls `rpc.readVerified` itself and so no longer models the runner, which now uses `readVerifiedChunked` (`runner.ts:817`). `ag16-single-member-displaces-quorum` stops at setup (`version 3 must be 2`) because Mallory's v2 is now pending instead of active, which is the fix. `ag11-fast-execute-and-stale-close` fails both cases: case A because that proof runs the package runner with no `executeSignature` (production now wires one in `core/agent.ts:192-198`), and case B as a live residual (see AG-11).
- Round-4 tests against `44d2ed4` (with the new-only imports removed): the `AG-17` route test fails for the right reason (`one session stored 10 policies despite daily limit 2`); the `AG-12` test fails for the right reason (unauthenticated pause `401`, expected `429`); the `AG-16` host and route tests fail on missing new API (`host.getActivePolicy is not a function`, `GET /policy/pending` 404). The pass-3 proof already showed the AG-16 behaviour itself.
- Nothing was loosened. Removed assertions were either replaced with stricter ones (`ag12-global-limiter.test.ts`; the server start tests moved to `core/agent.test.ts:229,269`) or inverted on purpose by the AG-13 rule (`ffc1447` removed "closed after approved unblocks"). One new assertion is vacuous: `host.test.ts:884-887` checks that the auditor records no `allowedPrograms` breach, but the auditor always writes `evaluations: []` (`packages/agent/src/audit/auditor.ts:431`), so the check cannot fail. The `policyHash` assertion on the line above it is the one that carries weight.
- Test hygiene, not counted: `#buildView` reads the chain through the default `RPC_URL` (`apps/server/src/core/config.ts:100`, mainnet). Any test that drives `createApp` through `PATCH /agent` without setting `RPC_URL` (for example `ag12-global-limiter.test.ts`) can therefore make outbound reads during `npm test`. `final-app.test.ts` pins `RPC_URL=http://127.0.0.1:9/`.

| Finding | Verdict | What is left |
|---------|---------|--------------|
| AG-11 (Low) | Server caller fixed for the fast path | `createVerifiedExecuteSignatureLookup` (`apps/server/src/agent-host/runner/execute-signature.ts:259-316`) checks both endpoints, slot, bytes, decode and the `vault_transaction_execute` accounts, and never accepts cancel, reject or close. Still open: case B. Members execute a routine config change that makes the agent's Active proposal stale, and anyone closes it (`vault_transaction_accounts_close` is permissionless) before the next run. The closed proposal is then classified `rejected` (`packages/agent/src/runner/rules.ts:207-210`, `observed` undefined), and the breach stays blocked for the episode (until the rule passes or a new policy) although nobody rejected it. Fail-closed liveness only. Smallest fix: for a closed index `<= staleTransactionIndex` with no verified execute, also look up verified `proposal_reject` or `proposal_cancel`; if none exists, classify it `stale`. AG-23 is a related lookup gap. |
| AG-12 (Medium) | Fixed, with one regression filed as AG-21 | `CF-Connecting-IP` is used only when the socket peer equals `TRUSTED_PROXY_PEER` (`apps/server/src/core/app.ts:168-178`, `trust proxy` stays false, `X-Forwarded-For` is ignored). The port is published on host loopback only (`apps/server/ops/compose.yml:20`), so a remote client cannot appear as the bridge peer. Sign-in is verified before any per-wallet charge (`app.ts:239-254`). Unauthenticated pause no longer bypasses `public`, and non-member 403s are charged (`app.ts:83-86,212-216`). Round 4 dropped round 3's per-session pause bucket: AG-21. |
| AG-13 (Medium) | Fixed | The `approved && closed` shortcut is gone. `classifyClosedProposal` (`rules.ts:196-211`) unblocks a closed proposal only on stored `executed`, dead-stale `draft`/`active`, or a verified execute signature, and terminal `rejected`/`cancelled` observations are monotonic (`rules.ts:311-326`). The proof passes. Sequences tried: approve, then cancel+close in one transaction; reject then close; approve, execute, close inside one poll (time lock 0); config change with an Approved proposal (stays `open-proposal`); stale index. None proposes twice for one breach inside the episode. |
| AG-14 (Low) | Fixed | The proof passes. `passedAfter` now covers `attempt`/`uncertain` (`rules.ts:414-424`); lost collisions release (`rules.ts:640-642`); rejected, cancelled and closed proposals follow the episode rule. Release by age (`runner.ts:561-579`) can fire even when step 2 has just found the blockhash not yet expired (`runner.ts:463`). It still cannot produce a second proposal: the next run drafts the same index `N = transactionIndex + 1`, Squads accepts only one create at `N`, and whichever create lands is adopted by the surviving entry (`runner.ts:334-361`). There is no collision retry when the winner is the agent key (`runner.ts:1171-1173`). No attacker input forces the age path, because `attempt.at` and the clock are server-side (`runner.ts:760,1113`). |
| AG-15 (Low) | Fixed | `readVerifiedChunked` caps each read at 100 accounts (`rules.ts:16`, `runner.ts:817-822`). Closed and terminal indexes retire (`rules.ts:477-489`), and `closedProposals` persists the episode block after retirement. |
| AG-16 (Medium) | Fixed for displacement, abort and alerts, with two new defects | The active policy lives only in the append-only `agent_policies` and is written only when `1 + coSignatures` reaches the threshold (`host.ts:658-701`, where `checkPolicy` refuses any invalid co-signature, `signature.ts:341-346`) or on a promoting co-signature (`store.ts:734-763`). The version is pinned to active+1 (`store.ts:576-585`), so "stale-version" never lets a member jump the slot. A single member cannot replace a co-signed pending (`signature.ts:160-177`). The auditor and briefing read only `getActivePolicy` (`host.ts:1240,1313`), and the runner gates breach alerts on `approved` (`runner.ts:993-998`). After activation, every run re-checks the threshold against the current two-endpoint snapshot (`runner.ts:763-767`). A removed or de-voted signer, or a raised threshold, therefore stops proposals at once, which is the right fail-safe. Such a policy cannot be topped up (`host.ts:759-765` answers `THRESHOLD_ALREADY_MET`, which is misleading) and needs a new version. The auditor keeps using it for verdict context only. Not closed: when no policy is active, the runner falls back to the pending version (AG-18), and the author of a draft can keep the slot indefinitely (AG-19). |
| AG-17 (Low) | Fixed per squadron and per wallet | Both write routes require a member session and `principal === signedBy` (`host.ts:607-618,744-746`). The signer is checked against the two-endpoint snapshot before the store transaction (`host.ts:620,634-639,739,784-791`); `requireMember` itself reads one endpoint (`apps/server/src/core/membership.ts:70`). Signature writes are refused at threshold 1 or once the hash is already active. Daily buckets are atomic inside `BEGIN IMMEDIATE` (`store.ts:410-448`). Pruning touches only pending rows and old counters (`store.ts:396-408`); the active tables keep their abort triggers (`store.ts:211-241`). Residual, not counted: the "session" bucket is per wallet, and wallets are free, so growth across squadrons is bounded only by 60 policy rows plus 60 signature rows per UTC day per multisig, each multisig costing one account rent. Pruning can still erase the policy that authorized an agent proposal (AG-18). |
| Triggers (item 4) | Defect: AG-20 | Runs are serialised per squadron (`runner.ts:729-736`, `auditor.ts:214-218`), and the watcher only enqueues (`host.ts:998-1006`), so a slow run never blocks the watcher loop. A crash after `appendAttempt` (`runner.ts:1117`) is resolved by the next run. Events are not coalesced, though, and the schedule walks squadrons serially (`host.ts:1043-1060`). |
| Auditor and briefing (item 6) | Sound | `createProposalAuditor` and `runBriefingDuty` get no key and no signer (`host.ts:1217-1252,1309-1326`). The auditor appends `advised` rows with `evaluations: []`, so it cannot lift a cool-down through `passedAfter`. The briefing only reads the log. Notification bodies come from fixed wording plus versions (`host.ts:1407-1411,1432-1452`), verdict text passes `sanitizeNotificationText` (`packages/agent/src/audit/verdict.ts:131-144`), Telegram is sent without `parse_mode` (`apps/server/src/notify/sinks.ts:36`), and briefing text passes `packages/agent/src/briefing/escape.ts`. The briefing read routes require a member session (`router.ts:260,267,283`), the id is validated, and the store path is built from a validated multisig (`packages/agent/src/briefing/store.ts:101-102`). |
| `deploy.sh` (item 7) | `--check` sound; `--apply` defect AG-22 | `--check` runs only `inspect`, `system df` and a read-only directory walk, and never `docker run` (`deploy.sh:504-531`). `--apply` never deletes the legacy volume, mounts it `:ro`, stops the container before copying, and refuses a non-empty new volume while an `ops` container is live. A re-run after an interrupted copy is treated as already migrated. |

### AG-18 (Medium): a pending policy that was never promoted drives real agent proposals, and the 24 h prune then deletes the only copy of the policy that authorized them

Files: `apps/server/src/agent-host/runner/host.ts:517-518` (`getPolicy` = active ?? pending), `host.ts:1392-1393` (runner `policy` and `policySignatures` callbacks), `host.ts:943,1029,1050` (runs gated on `getPolicy`), `host.ts:792-824` (promotion decided from rows read outside the store transaction), `store.ts:734` (promotion happens only inside `POST /policy/signatures`), `store.ts:396-406` (prune), `router.ts:135` (`GET /policy` serves the fallback).

Proof: `final-host.test.ts` "AG-18" fails on `33cb021`: `agent proposed on chain (status=proposed, sent=1) under policy 34cbffbd… that was never ACTIVE; after pruning agent_policies rows=0, agent_policy_signatures rows=0, GET /policy -> 404`.

Concrete input:
1. A 3-of-3 squadron (Alice, Bob, Carol) with an Initiate-only agent and no active policy. Alice sends `PUT /policy` v1, Bob sends `POST /policy/signatures`, and the response is `waitingForSignatures` (2 of 3).
2. The members execute a config change that lowers the threshold to 2. Nothing re-evaluates the pending row, so it is never promoted.
3. The next run calls `getPolicy`, which returns pending v1, and `listPolicySignatures` returns the pending rows. `checkPolicyThreshold` reports `approved`, and the agent creates a proposal under v1, which exists only in the mutable `agent_pending_policies`.
4. After the TTL, any policy write or `prunePendingPolicies` deletes v1 and its signatures (`store.ts:398-406`). The append-only log keeps `policyHash` only, so who signed the policy behind an on-chain agent proposal is lost, and `GET /policy` returns 404.

The same state is reachable without a config change. Two co-signers whose `POST /policy/signatures` interleave each read the stored co-signatures before the other's insert (`host.ts:792`, then awaits at `host.ts:804`), so each computes `promote: false`, and the pending row ends up holding the threshold without promotion. When an active policy exists, the runner ignores that pending row, and the members' completed approval silently expires.

Smallest fix: the runner callback (`host.ts:1392`) returns `store.getActivePolicy` only, or forces `mayPropose: false` on a pending fallback. Promotion is decided inside the `BEGIN IMMEDIATE` transaction from the stored rows plus the new signature, and a pending row whose verified signatures meet the current threshold is promoted on read (before each run and in `getPendingPolicyState`) instead of being left to expire.

### AG-19 (Low): one member keeps the single pending slot indefinitely by revising their own draft before it expires

Files: `packages/policy/src/signature.ts:170-171` (author revision is allowed while the draft has 1 valid signature), `apps/server/src/agent-host/runner/store.ts:568,610` (each revision resets `expires_at = storedAt + ttl`). No client implements `POST /policy/signatures` or inline `coSignatures` (no match under `apps/web/src`, `apps/android`, `apps/ios`).

Proof: `final-host.test.ts` "AG-19" fails on `33cb021`: `Alice still locked out 10799000 ms after Mallory first took the pending slot (TTL 3600000 ms): 409 PENDING_POLICY_LOCKED`.

Concrete input: on a 2-of-3 squadron with v1 active, Mallory sends `PUT /policy` v2 and then re-sends a trivially different v2 just before each expiry, which takes one write per TTL (24 h by default) against a cap of 20 per day. Every `PUT /policy` v2 by Alice or Bob gets `409 PENDING_POLICY_LOCKED`. The only way out is an inline co-signed `PUT` collected out of band, which no client offers. The active policy and pause are unaffected; policy changes are blocked.

Smallest fix: on `author-revision`, keep the existing `expires_at` (do not extend it), and do not let the author of a pending draft that expired without a co-signature author the next one until a full TTL has passed.

### AG-20 (Medium): watcher events are not coalesced; one Initiate member's burst of proposals starts one full run and one full audit scan per event, and stalls every other squadron's schedule

Files: `apps/server/src/watcher/runtime.ts:52-53,59` (one `watcher.proposal` per new active proposal), `apps/server/src/agent-host/runner/host.ts:998-1006` (unbounded `#inflight`), `host.ts:1013-1035`, `packages/agent/src/runner/runner.ts:714-736` (one queued run per event), `packages/agent/src/audit/auditor.ts:234-237` (one full `scan` per event), `host.ts:1043-1060` (`pollAll` awaits each squadron in turn).

Proof: `final-host.test.ts` "AG-20" fails on `33cb021`: `25 watcher events produced 25 runner runs and 25 market price calls`.

Concrete input: a member with Initiate on squadron A (it can be their own multisig with an agent, a policy and a registered device) creates K vault proposals within one watcher poll. Proposal rent is recoverable after reject and close, so the cost is close to transaction fees only. The result is K runner runs, each doing two-endpoint reads, a keyed CoinGecko price call, `sizeOptions` and one append-only run row, plus K auditor scans that each re-read `historyLimit` proposals. The next `pollAll` waits behind A's queue, so scheduled runs, audits and briefings for every other squadron are delayed for the length of that queue.

Smallest fix: coalesce per squadron in `enqueueWatcherEvent`. Keep at most one queued (not yet started) run and one queued scan per multisig, and drop further events while one is queued, because the queued run reads the latest chain state anyway. Give `pollAll` a per-squadron timeout, or skip a squadron whose queue is busy.

### AG-21 (Medium): round 4 removed the per-session pause limiter, so any signed-in member sends unlimited pure-pause requests, each doing an outbound membership read and a view build

Files: `apps/server/src/core/app.ts:209-218` (any valid session skips `public`; only `pause:denied` is checked), `app.ts:83-86` (charged on 403 only), `apps/server/src/routes/agent/router.ts:213-216` (pause-only skips `agent:write`), `apps/server/src/core/membership.ts:67-74` (one `getAccountInfo` per request), `host.ts:886-906` (`#buildView` per request). Round 3 had `enforceLimit(res, agent:pause:${multisig}:${sessionAddress}, max(SESSION_RATE_LIMIT_MAX, 30))` at `c96a546:apps/server/src/core/app.ts:200-209`; `33cb021` deleted it.

Proof: `final-app.test.ts` "AG-21" fails on `33cb021`: `300 pure-pause requests from one session: statuses=[[200,300]], outbound membership reads=300 (RATE_LIMIT_MAX=120)`.

Concrete input: sign in with wallet W, a member of its own 1-of-1 multisig M that has an agent key, then loop `PATCH /v1/squadrons/M/agent` with body `{"paused":true}` and `Authorization: Bearer <W session>`. No request ever returns 429, and each one costs one primary-RPC read plus the two-endpoint view reads. A shared RPC quota exhausted this way turns every member's `requireMember` into `503 MEMBERSHIP_UNAVAILABLE`, which blocks pausing for every squadron.

Smallest fix: restore a per-session, per-squadron pause bucket (`agent:pause:<multisig>:<address>`, at most `max(SESSION_RATE_LIMIT_MAX, 30)` per window) inside the exemption at `app.ts:210-218`, charged before `next()`. Return early without `#buildView` when the key is already paused.

### AG-22 (Medium): `deploy.sh --apply` re-run after an interrupted state copy starts the server on the partial volume

Files: `apps/server/ops/deploy.sh:659-668` (the old `ops` container is stopped and removed before the copy), `deploy.sh:681-688` (a failed `cp -a` exits 1, leaving a partial new volume), `deploy.sh:479-491` (legacy present, new volume non-empty, no `ops` container: `skipped already_migrated`), `deploy.sh:719` (`compose up`). There is no completion marker.

Proof: `final-deploy.test.ts` (stubbed docker only) fails on `33cb021`: `re-run after a failed copy printed "STATE-MIGRATION skipped files=2 bytes=4096" and ran docker compose up on the partial volume (2 of 5 files)`.

Concrete input: the first `--apply` hits ENOSPC halfway through `cp -a /from/. /to/`. By then the old container is already gone. The operator frees disk and re-runs `--apply`, and the server starts on a volume holding part of `opensquadron.sqlite` and part of `agent-keys/`. Depending on which files are missing, the result is a corrupt database, lost sealed keys, or an agent audit log missing its latest attempt rows; the dedupe state that prevents a second proposal for one breach lives in that log. The legacy volume is kept, so the data can be recovered by hand.

Smallest fix: after the count check passes (`deploy.sh:697-703`), write `/to/.opensquadron-migrated` (holding the legacy name and counts) from the copy container. In `decide_state_migration`, when the legacy volume exists and the new one is non-empty without that marker, return `refused partial_migration`. Alternatively, copy into `/to/.staging` and rename only after verification.

### AG-23 (Low): the AG-11 execute lookup scans only the newest 20 signatures on the proposal PDA, so 20 cheap transactions hide a real execute

Files: `apps/server/src/agent-host/runner/execute-signature.ts:28,207,278-283` (`limit` 20, no `before` pagination, candidates from those pages only); `packages/agent/src/runner/rules.ts:196-211` (no signature found: `rejected`).

Proof: `final-app.test.ts` "AG-23" fails on `33cb021`. The control finds the execute, but with 20 newer spam signatures `lookup returned null`.

Concrete input: tranche 1 (#N) is approved and executed with time lock 0, and anyone closes it (permissionless) before the next run. Within the same window an outsider sends 20 successful 5,000-lamport transactions that list `proposalPda(multisig, N)` as a read-only account. The lookup returns `null`, #N is classified `rejected`, and tranche 2 of the same breach is blocked as `rejected-episode` until the rule passes or members sign a new policy. This fails closed and is not permanent.

Smallest fix: page `getSignaturesForAddress` with `before` up to a fixed bound (for example 10 pages), stopping at the agent's recorded `createSig` for #N, and look up `transactionPda` as well.

COUNTS4 block=0 high=0 medium=4 low=3

## Fix round 5

All six findings from the final pass (AG-18 through AG-23) plus offline test network isolation are fixed at their root causes on branch `task/FIX-QA03C5`, each backed by a regression test adapted from the failing proof tests.

- **AG-18 (Medium) — Active policy only, explicit recorded promotion, safe pruning:**
  - **Rule & numbers:** `host.getPolicy()`, runner callbacks (`store.getActivePolicy` / `store.listActivePolicySignatures`), the auditor, and breach alerts read strictly from promoted rows in append-only `agent_policies` / `agent_policy_signatures` (zero fallback to `agent_pending_policies`). With no active policy, the runner records an `advised` run (`options: []`, `evaluations: []`, 0 proposals, 0 alerts) explaining why. Policy promotion is an explicit append-only event recorded in `agent_policy_promotions` (protected by `BEFORE UPDATE` and `BEFORE DELETE` abort triggers) inside `BEGIN IMMEDIATE` transactions serialized per multisig (`#withPolicyLock`), evaluating stored pending signatures plus the incoming signature against the current two-endpoint voting members and threshold (`threshold > 1`). On-chain threshold or membership changes never auto-promote a pending policy; an active policy remains active only while its recorded signers still meet the current threshold of current voting members, otherwise proposing is suspended (`409 POLICY_SUSPENDED` on signature top-up attempts) until members sign a new version (`vN + 1`). Pruning never deletes an active policy, its signatures, its promotion row, or any pending policy/signature referenced by an `attempt`, `proposed`, or `send-uncertain` row in `agent_audit_events`.
  - **Tests:** `AG-18: runner, auditor and alerts use ONLY an explicitly promoted active policy; threshold changes never auto-promote pending; pruning never erases active or proposal-referenced policies` (`apps/server/src/agent-host/runner/host.test.ts`).

- **AG-19 (Low) — Bounded pending slot lifetime and author revision cap:**
  - **Rule & numbers:** `MAX_PENDING_POLICY_AUTHOR_REVISIONS = 3` (`packages/policy/src/signature.ts`); pending TTL defaults to `24 h` (`DEFAULT_PENDING_POLICY_TTL_MS = 86_400_000` ms, bounds `1_000` ms to `7 d`). When an author first opens a pending slot for `(multisig, version, signed_by)`, `agent_pending_author_locks` records `lock_expires_at = first_opened_at + ttlMs`. Author revisions preserve `expires_at` and `lock_expires_at` (never extending them), increment `revision_count`, and are refused at `revisionCount >= 3` (`409 PENDING_POLICY_REVISION_LIMIT`). Re-submitting after expiry inherits the spent `lock_expires_at`. Another voting member may replace an un-cosigned (`validSignatures === 1`) pending draft immediately once `now >= lockExpiresAt` (`author-slot-expired`) or `revisionCount >= 3` (`over-revised`); co-signed drafts (`validSignatures >= 2`) remain protected until `expiresAt`.
  - **Tests:** `AG-19: canReplacePendingPolicy caps author revisions and author slot lifetime so another member can replace` (`packages/policy/test/signature.test.ts`); `AG-19: author revisions do not extend pending expiry, over-revised drafts can be replaced immediately, and re-squatting after expiry cannot lock out other members` (`apps/server/src/agent-host/runner/host.test.ts`).

- **AG-20 (Medium) — Trigger coalescing, minimum intervals, global concurrency caps, fair poll:**
  - **Rule & numbers:** Per-squadron coalescing caps work at `1` in-flight plus at most `1` queued run and `1` in-flight plus at most `1` queued audit scan; additional events arriving while queued collapse into the single queued slot covering all interim events. Automated watcher and poll triggers enforce per-squadron minimum intervals (`DEFAULT_MIN_WATCHER_RUN_INTERVAL_MS = 5_000` ms in `packages/agent/src/runner`, `DEFAULT_MIN_RUN_INTERVAL_MS = 5_000` ms and `DEFAULT_MIN_AUDIT_INTERVAL_MS = 5_000` ms in `apps/server/src/agent-host/runner`), while explicit `runNow` and direct `auditSquadron` bypass the interval. Global concurrency is capped at `DEFAULT_MAX_CONCURRENT_RUNS = 4` and `DEFAULT_MAX_CONCURRENT_AUDITS = 4`. `pollAll()` rotates starting position round-robin (`#pollCursor`), skips squadrons already busy in flight, runs up to `DEFAULT_POLL_CONCURRENCY = 4` squadrons concurrently, and enforces `DEFAULT_POLL_SQUADRON_TIMEOUT_MS = 15_000` ms per squadron slot so one slow or busy squadron cannot stall others beyond one timeout window.
  - **Tests:** `AG-20: AgentRunner coalesces concurrent watcher bursts to at most 1 in-flight + 1 queued and throttles rapid sequential watcher runs` (`packages/agent/src/runner/runner.test.ts`); `AG-20: 25 watcher events coalesce per squadron for runs and audits, respect minimum intervals and global concurrency caps, and pollAll stays fair across slow/busy squadrons` (`apps/server/src/agent-host/runner/host.test.ts`).

- **AG-21 (Medium) — Pre-membership per-session and per-squadron limits on pause and every agent write route:**
  - **Rule & numbers:** Pure pause (`PATCH /v1/squadrons/:multisig/agent` with `{"paused":true}`) enforces strict per-`(multisig, session)` (`DEFAULT_AGENT_PAUSE_RATE_MAX = 15`, `AGENT_PAUSE_RATE_MAX`) and per-`session` (`DEFAULT_AGENT_PAUSE_SESSION_RATE_MAX = 30`, `AGENT_PAUSE_SESSION_RATE_MAX`) limits inside the `app.ts` exemption before `next()` (and before `requireMember`), staying reachable when the shared `public` address limit is exhausted while keeping `pause:denied` on 403; repeat pure-pause on an already-paused key returns early with zero outbound chain reads (`skipChainReads: true`). Every agent write route (`PUT /policy`, `POST /policy/signatures`, `POST /agent`, `PATCH /agent`) runs `limitAgentWriteBeforeMembership` before `requireSquadronMember`, authenticating locally from SQLite (zero RPC reads) and enforcing `30` per `(multisig, session)` / `60` per `session` on `agent:write` and `6` per `(multisig, session)` / `12` per `session` on `agent:run-now`.
  - **Tests:** `AG-21: pause and every agent write route enforce strict per-session and per-squadron limits BEFORE any outbound membership read while pause stays reachable under shared-peer flood` (`apps/server/src/core/ag12-global-limiter.test.ts`).

- **AG-22 (Medium) — Atomic, resumable state volume migration in `deploy.sh`:**
  - **Rule & numbers:** `apps/server/ops/deploy.sh` writes `.opensquadron-migrating` (version `1` manifest of legacy top-level entries) into the destination volume, copies into `.opensquadron-staging/` via `cp -a /from/. /to/.opensquadron-staging/`, verifies exact file count, exact byte total, and `opensquadron.sqlite` SHA-256 against the legacy volume on staging, promotes staged entries, re-verifies the final volume, fsyncs and atomically renames `.opensquadron-migrated.tmp` to `.opensquadron-migrated`, and removes `.opensquadron-migrating`. A non-empty destination without `.opensquadron-migrated` is treated as incomplete: when `.opensquadron-migrating` is valid and contains no foreign entries (`resumable`), `--apply` removes only entries recorded in `.opensquadron-migrating` (via Node `fs.rmSync`, no shell `rm` with variables) and re-copies; when foreign entries (`foreign`) or no migration marker (`unmarked`) are present, `--apply` refuses without deleting any file and never starts the server. `--check` inspects read-only (never `docker run`) and reports the exact decision and reason (`copied`, `skipped`, `refused`).
  - **Tests:** `deploy.sh state volume migration covers copied, skipped, resumable and refused cases in --check and --apply with stubbed docker` and `AG-22: atomic resumable migration executes real marker, staging, DB checksum, resume and foreign-file refusal logic on temp directories via stubbed docker` (`apps/server/ops/ops.test.ts`).

- **AG-23 (Low) — Paginated two-endpoint verified execute lookup until creation slot:**
  - **Rule & numbers:** `createVerifiedExecuteSignatureLookup` (`apps/server/src/agent-host/runner/execute-signature.ts`) scans up to `DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT = 100` (max `1_000`) signatures per page across up to `DEFAULT_EXECUTE_SIGNATURE_MAX_PAGES = 10` (max `25`, `1_000` signatures per PDA per endpoint) and `DEFAULT_EXECUTE_SIGNATURE_MAX_TX_CHECKS = 1_000` (max `2_500`) verified transaction fetches, paging `getSignaturesForAddress` with `before` on both RPC endpoints and stopping once the page reaches the proposal's creation slot (`minSlot`) or `createSig` (`untilSig`) supplied by `proposalCreationHints` (`packages/agent/src/runner/rules.ts`). The lookup checks `proposalPda` first and falls back to `transactionPda` when spam signatures push execute out of the `proposalPda` window.
  - **Tests:** `AG-23: verified execute lookup pages through both endpoints up to creation slot and falls back to transactionPda so spam signatures cannot hide a real execute` (`apps/server/src/agent-host/runner/host.test.ts`).

- **Offline test network isolation:**
  - **Rule & numbers:** `apps/server/src/core/test-offline-guard.ts` auto-installs when `NODE_TEST_CONTEXT` is set (bypassed only by `OPENSQUADRON_ALLOW_LIVE_NETWORK=1`), blocking any non-loopback TCP (`net.Socket.prototype.connect`), TLS (`tls.connect`), UDP (`dgram.Socket.prototype.connect` / `send`), or `globalThis.fetch` attempt with `OfflineNetworkGuardError` and forcing `process.exitCode = 1` on `beforeExit` even if application code catches the error. Server tests pin unroutable loopback RPC URLs (`http://127.0.0.1:9/`, `http://127.0.0.2:9/`) and `apps/server/src/routes/market-cmc/market-cmc.test.ts` stubs non-CoinGecko external fetches instead of forwarding to real `fetch`.
  - **Tests:** `offline network guard identifies loopback vs non-loopback hosts`, `offline network guard blocks TCP, TLS, UDP and fetch to non-loopback addresses while allowing loopback and Unix sockets`, and `offline network guard fails a node --test run even when application code catches the socket error` (`apps/server/src/core/test-offline-guard.test.ts`).

## Verification of round 5

Checked at `0281b73` (branch `task/FIX-QA03C5`) against `521e8df`, limited to AG-18 to AG-23, the offline guard, and regressions caused by those fixes. No source file was changed. Offline suites: `@opensquadron/policy` 82/82, `@opensquadron/agent` 114/114, `@opensquadron/server` 211/211. The final-pass proofs (`final-app.test.ts`, `final-deploy.test.ts`, `final-host.test.ts`, re-pointed from `FIX-QA03C4` to `FIX-QA03C5` only) now pass 6/6, so the fixed code handles every input that failed on `33cb021`. `deploy.sh --check --env-file <missing scratch path>` exits 0 and reports `legacy=ops_opensquadron-state (exists) new=opensquadron-server_opensquadron-state (absent)`, `STATE-MIGRATION copied`; the worktree is unchanged afterwards. `--apply` was not run.

| Finding | Verdict | What is left |
|---------|---------|--------------|
| AG-18 (Medium) | Closed | `getPolicy` and the runner, auditor and alert callbacks read only `agent_policies` (`host.ts:739-741,1700,1779-1797`). With no active policy, the runner writes one `advised` row and proposes nothing (`runner.ts:827-847`). Promotion is decided inside `BEGIN IMMEDIATE` from stored rows plus the new signature (`store.ts:1013-1083`), serialised per squadron (`host.ts:744-755`), and recorded in the append-only `agent_policy_promotions`. A threshold drop never promotes a pending policy; an active policy that loses its threshold is suspended (`runner.ts:858-876`). Pruning keeps active rows (abort triggers `store.ts:246-297`) and any pending row named by an attempt or proposal (`store.ts:474-535`). Not counted: if the threshold drops to 1 while a co-signed pending exists, `POST /policy/signatures` answers `THRESHOLD_ALREADY_MET` (`host.ts:1003`) and a new `PUT` gets `PENDING_POLICY_LOCKED`. Policy changes are blocked until the TTL runs out (fail-closed, bounded). |
| AG-19 (Low) | Closed | Revisions keep `expires_at` and the per-author lock, and stop at 3 (`store.ts:797-835`, `signature.ts:195-216`). A re-submission after expiry inherits the used-up lock, so another voter can replace it at once. Lock rows are pruned 7 days after they expire (`store.ts:528-535`), so the author gets one TTL per 8 days at most. Not counted: two authors whose locks have both expired can replace each other's uncosigned drafts until one draft is co-signed. |
| AG-20 (Medium) | Closed (no per-run deadline: see AG-24) | 25 events on one squadron: 1 run in flight and 1 queued; the proof passes (`host.ts:437-512`). 50 squadrons with one event each: a FIFO limiter runs at most 4 runs and 4 audits at once (`host.ts:390-413`). `pollAll` rotates its start point, runs 4 workers, skips busy squadrons and stops waiting after 15 s (`host.ts:1378-1470`). A hung run: that squadron stays busy and its events coalesce, so there is no growth. But `ConcurrencyLimiter.run` (`host.ts:399-412`) has no deadline, so a hung run holds one of the 4 global slots forever, and 4 hung runs stop every agent run. AG-24 is a cheap way to cause long runs. Not counted: the queued follow-up run is dropped by the runner's own 5 s watcher throttle (`runner.ts:767-774`), so later events are picked up only by the next scheduled run. |
| AG-21 (Medium) | Closed | Pure pause charges `agent:pause:<multisig>:<session>` (15) and `agent:pause:session:<session>` (30) inside the `public` exemption, before `next()` and so before `requireMember` (`app.ts:239-251`). Pause therefore still answers when the shared address bucket is exhausted. An already-paused key returns without chain reads (`host.ts:1186`). Every write route runs `limitAgentWriteBeforeMembership` (local SQLite session lookup, `auth.ts:100-105`) before `requireSquadronMember` (`router.ts:155-192,214-270`). Not counted: the same free-wallet Sybil residual as AG-17. |
| AG-22 (Medium) | Closed | Copy into `.opensquadron-staging`. File count, bytes and the `opensquadron.sqlite` SHA-256 are checked on staging and again after promotion. Only then is the `.opensquadron-migrated` marker written (tmp, fsync, rename) (`deploy.sh:763-812`). A re-run with a valid `.opensquadron-migrating` and only listed names resumes (`resumable`). Foreign names, a malformed marker or no marker are refused, and the script exits before `compose up` (`deploy.sh:474-571,738-741,828`). In apply mode, if inspecting the new volume fails, the decision is `refused` (`deploy.sh:722-736`). If measuring the legacy volume fails, the here-string hides it (`deploy.sh:763`), but the empty expected values then fail verification, so it still fails closed. `--check` only runs `inspect`, `system df` and a read-only walk. Not counted: an apply-mode run with the legacy volume absent never inspects the new volume (`deploy.sh:498-504,722`), so a partial new volume is started on only if an operator first deletes the legacy volume. A crash between the marker rename and removal of `.opensquadron-migrating` leaves a volume that is refused until someone fixes it by hand. |
| AG-23 (Low) | Closed with a new defect (AG-24) | The lookup pages with `before` on both endpoints, stops at `minSlot` or `untilSig`, and falls back to `transactionPda` (`execute-signature.ts:283-444`). The 20-spam proof passes. The bound is still cheap to exceed: 1,000 successful transactions that list `proposalPda(multisig, N)` (about 0.005 SOL) use up the shared `maxTxChecks` (`execute-signature.ts:417`), so `transactionPda` is never scanned (`:441`), the lookup returns `null`, and #N is classified `rejected`. This is fail-closed; the fix belongs with AG-24. |
| Offline guard | Holds, with coverage gaps (not counted) | Preloading the guard into every test process (`NODE_OPTIONS=--import .../test-offline-guard.ts`) gives agent 114/114 and server 211/211 with no violation. The guard installs only in processes that import `core/config.ts` or `core/errors.ts` (`test-offline-guard.ts:203-208,229`). It never runs for `packages/agent` tests, or for the child that `boot.test.ts:23-26` starts with a replaced env (no `NODE_TEST_CONTEXT`). Its only off switch is the exact `OPENSQUADRON_ALLOW_LIVE_NETWORK=1`, but the guard turns off silently if that is exported in the shell. DNS resolution is not intercepted. |

### AG-24 (Medium, new in round 5): one cheap spam input makes every agent run do up to about 2,000 verified `getTransaction` calls per closed proposal

Files: `apps/server/src/agent-host/runner/execute-signature.ts:30-34,415-424` (defaults: 100 signatures per page, 10 pages per PDA, 1,000 transaction checks; each check fetches the transaction from both endpoints in turn, and may also resolve lookup tables through `readVerified`), `packages/agent/src/runner/runner.ts:968-993` and `packages/agent/src/runner/rules.ts:521-535` (a `null` result records nothing, so the index is looked up again on every run), `apps/server/src/core/agent.ts:192-198` (production uses the defaults).

Input: an agent proposal #N on squadron M is executed and closed inside one poll (the AG-11/AG-23 setting). This also works on the attacker's own multisig with its own agent. Anyone then sends 1,000 successful 5,000-lamport transactions that list `proposalPda(M, N)` as a read-only account. Each later run of M (every scheduled tick and every watcher trigger) makes about 20 page calls and 2,000 `getTransaction` calls against the server's two keyed RPC endpoints. These run one after another and take minutes. This continues until the rule passes or a new policy is signed. Each such run holds one of the 4 global run slots with no deadline (AG-20 residual). The shared RPC quota is the same one `requireMember` uses, so exhausting it turns member pause into `503 MEMBERSHIP_UNAVAILABLE`, the impact class of AG-21. Before round 5 the same input cost at most 40 transaction fetches per run.

Smallest fix:
- Persist the scan result per index (last scanned signature on each endpoint), and only re-scan signatures newer than it on later runs.
- Give each run one budget for the whole lookup (for example 100 transaction checks), shared across all candidates.
- Scan `transactionPda` with its own budget.
- Add a per-run deadline in `ConcurrencyLimiter.run`, or around the runner call, that releases the slot.

COUNTS5 block=0 high=0 medium=1 low=1

## Fix round 6

Both remaining findings from round 5 verification (AG-24 Medium and AG-11 Low) are fixed at their root causes on branch `task/FIX-QA03C6`, each backed by offline regression tests that fail against `7fd4d18`. Earlier report sections are untouched.

- **AG-24 (Medium) — Persisted outcomes and scan cursors, bounded per-run RPC budget, run/audit deadlines, isolated pause budget, cheaper execute identification:**
  - **1. Remember decided outcomes and scan cursors:** `StoredRunEvent` (`packages/agent/src/runner/types.ts`, `store.ts`, `rules.ts`, `runner.ts`) persists every observed proposal state (`draft`, `active`, `approved`, `executed` with `executeSig`, `rejected`, `cancelled`, and dead-stale `draft`/`active`) in the append-only audit store (`FileAuditStore` and SQLite `agent_audit_events`). Once a proposal's final state is decided (`isTerminalObservedState`), `closedAwaitingExecuteSignature` and the runner skip it permanently (0 further lookups across runs and restarts). For undecided closed proposals whose scan stops early, `executeLookupCursors` records each endpoint's contiguous-prefix `before` signature cursor on both `proposalPda` and `transactionPda` (plus `sawReject`/`sawCancel`), so subsequent runs continue strictly backwards from the last checked signature without rescanning earlier pages or post-close spam.
  - **2. Bounded per-run RPC budget and fail-closed unfinished lookups:** Each run gets one shared per-run RPC call budget (`DEFAULT_RUN_RPC_BUDGET = 120` calls/run, configurable `10..2_000`, inside a host-wide agent background pool `DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW = 600` calls per `60_000` ms window). All closed-proposal lookups in one run share one lookup sub-budget (`DEFAULT_LOOKUP_RUN_RPC_BUDGET = 60` calls/run, configurable `2..500`, reserving `RESERVED_POST_LOOKUP_RPC_CALLS = 20` calls for post-lookup work) and one per-proposal scan bound (`DEFAULT_LOOKUP_MAX_SIGNATURES_PER_PROPOSAL = 50` signatures/proposal/run: `25` on `proposalPda` + `25` on `transactionPda`, configurable `2..1_000`). When the budget or scan bound is spent, the lookup returns `{ status: "unfinished", cursor, reason }`, the run persists `executeLookupCursors` and `unfinishedLookups`, records `"lookup unfinished"` in the run record, keeps that breach blocked (`lookup-unfinished`, fail closed), and continues evaluating and proposing for any other breached rules.
  - **3. Per-run and per-audit deadlines:** `AgentRunner` and `AgentHost`'s `ConcurrencyLimiter` (`apps/server/src/agent-host/runner/host.ts`) enforce hard wall-clock deadlines (`DEFAULT_RUN_DEADLINE_MS = 30_000` ms per run, half a 60 s schedule tick and 3x the 10 s single-RPC timeout; `DEFAULT_AUDIT_DEADLINE_MS = 20_000` ms per read-only audit scan, 2x the single-RPC timeout; both configurable `50..300_000` ms). When a deadline fires, the slot's `AbortController` immediately aborts in-flight HTTP/RPC calls (including `execute-signature.ts` `fetch` requests via `AbortSignal.any` and `AsyncLocalStorage`-scoped runner/auditor RPC wrappers), releases the concurrency slot immediately so 4 hung runs or audits can never stall other squadrons beyond one deadline window, and records one timeout error event in the append-only audit store.
  - **4. Pause isolated from agent slots and RPC budgets:** `AgentHost.patchAgent` always passes `{ skipChainReads: true }` on every pure pause (`{"paused":true}`), making 0 agent RPC calls and never touching agent concurrency slots or budgets. `apps/server/src/routes/agent/router.ts` routes pure pause through `requirePauseOrSquadronMember`, which uses its own dedicated per-window reserved membership RPC budget (`DEFAULT_PAUSE_RESERVED_RPC_BUDGET = 60` reads/window, configurable `1..2_000`, covering 2x the 30/session pause rate limit) completely independent of the agent's 600/min background RPC pool and 4 run slots. If upstream membership RPC returns `503 MEMBERSHIP_UNAVAILABLE`, pure pause falls back to the session's already-verified membership within `DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS = 300_000` ms (5 min; bounded LRU cache of 4,096 entries, strictly gated by `session.expiresAt > now`, never populated for non-members, and immediately evicted on any live `403 NOT_A_MEMBER`).
  - **5. Cheaper execute identification and worst-case bound:** `createVerifiedExecuteSignatureLookup` (`apps/server/src/agent-host/runner/execute-signature.ts`) scans `proposalPda` first with `DEFAULT_EXECUTE_SIGNATURE_SCAN_LIMIT = 25` signatures/page, then `transactionPda` with its own reserved slice. `getSignaturesForAddress` pre-filtering skips failed (`err !== null`), unconfirmed, pre-creation (`slot < minSlot`), `untilSig`, and endpoint-slot-mismatched items with **0 `getTransaction` calls**. Remaining candidates fetch `primary` first and run `preFilterSquadsCandidate` checking `SQUADS_PROGRAM_ID`, Squads instruction discriminator (`vault_transaction_execute`, `proposal_reject`, `proposal_cancel`, `proposal_cancel_v2`), required signer index, verified member signer set (when `!isStale`), and static account keys; unrelated transactions are rejected in **1 primary `getTransaction` call, 0 secondary calls, and 0 ALT `readVerified` calls**. Only matching candidates fetch `secondary`, verify slot and byte-for-byte equality, resolve ALTs via `readVerified`, and canonically decode. **Worst-case bound:** under 1,000 cheap successful unrelated transactions targeting `proposalPda` only, `transactionPda` finds the real execute on Run 1 in ~32 RPC calls (down from ~2,020); under 1,000 spam transactions targeting both `proposalPda` and `transactionPda`, each run does at most **54 RPC calls per proposal** (2 page calls + 25 primary tx fetches per PDA, 50 signatures scanned) and at most **60 lookup RPC calls total per run** across all closed proposals (out of 120 total run RPC calls, 600/min host-wide across all 4 slots), continuing incrementally via stored cursors and dropping to **0 calls** once decided.
  - **Tests:**
    - `AG-24: runner remembers decided outcomes, persists incremental lookup cursors, enforces bounded lookup budget, records lookup unfinished and continues with other rules` (`packages/agent/src/runner/runner.test.ts`).
    - `AG-24: AgentRunner enforces runDeadlineMs by aborting hung RPC calls, releasing the run slot, and recording the timeout` (`packages/agent/src/runner/runner.test.ts`).
    - `AG-24: closed-proposal lookup pre-filters unrelated txs cheaply, stays within per-run RPC budget under 1000-tx spam, resumes incrementally without rescanning, and never looks up decided proposals again` (`apps/server/src/agent-host/runner/host.test.ts`).
    - `AG-24: runDeadlineMs and auditDeadlineMs abort in-flight RPC calls, release concurrency slots, and record timeouts so 4 hung runs or audits never stall other squadrons` (`apps/server/src/agent-host/runner/host.test.ts`).
    - `AG-24: pause returns 200 while 4 hung runs saturate all slots and exhaust the agent RPC budget, and falls back to fresh verified membership on upstream 503` (`apps/server/src/routes/agent/agent.test.ts`).

- **AG-11 (Low) — Closed stale proposals classified from stored last observed state; unobserved closes fail closed with run-record note:**
  - **Rule:** `AgentRunner` now persists every observed status transition for tracked proposals (including non-stale `draft` and `active`) into append-only `observedProposals`. `classifyClosedProposal` (`packages/agent/src/runner/rules.ts`) accepts `isStale` (`index <= staleTransactionIndex`) and `lookupUnfinished`: a closed proposal last observed `draft` or `active` when `observed.stale || isStale` (and not contradicted by verified `proposal_reject`/`proposal_cancel` or an unfinished lookup) classifies as `"stale"` and unblocks. Approved closures without verified execute proof still fail closed (AG-13), and an unobserved close (`observed === undefined` with no verified execute signature) remains `"rejected"` for the episode (fail closed) and explicitly states in `record.error` that the closed proposal was unobserved before closure and treated as rejected for this episode.
  - **Tests:** `AG-11: closed stale proposal uses stored last observed state while unobserved close stays rejected for this episode and says so in the run record` (`packages/agent/src/runner/runner.test.ts`).

## Verification of round 6

Checked at `77d4b2f` (branch `task/FIX-QA03C6`) against `7fd4d18`, limited to AG-24, AG-11 and defects introduced by their fix. No source file was changed. Offline suites: `@opensquadron/policy` 82/82, `@opensquadron/agent` 117/117, `@opensquadron/server` 214/214. Proofs, run against this worktree from a scratch directory: `ag24-five-runs.test.ts` (3/3) and `ag25-pause-reserve.test.ts` (2/2).

| Point | Verdict | What is left |
|-------|---------|--------------|
| AG-24.1 | Closed, with a new defect (AG-27) | Decided outcomes are appended to `observedProposals` and skipped from then on (`runner.ts:1243`, `rules.ts:398-408`). Cursors are appended per run and loaded last-wins (`runner.ts:1121,1304-1311`, `rules.ts:512-516`). The SQLite store keeps the full payload through the shared schema (`store.ts:388,411`). Input: 1,000 successful spam transactions naming both PDAs, then the execute and the close. Over 5 consecutive runs each run used 29 calls (limit 60), no signature was fetched twice, and every run ended `unfinished` with a cursor 25 signatures further back. The execute was found on run 41 and stored as decided. New: a transient miss now becomes a permanent decision (AG-27). |
| AG-24.2 | Closed, with a new defect (AG-26) | Lookup budget = min(60, run remaining - 20) (`runner.ts:1220-1228`). An unfinished lookup blocks only its own breach key (`rules.ts:841-846`, `runner.ts:1540`). Spam alone cannot hold the block permanently. Only spam landed between the execute and the first lookup run counts, and each run moves 25 signatures further back, so 1,000 spam transactions buy about 41 runs. While a breach is blocked, members see an `advised` run whose `error` reads "Closed proposal #N: lookup unfinished (...); keeping breach blocked until next run." No push alert is sent (`runner.ts:1541-1542`, `alertOnBreach` false). A permanent hold is still possible through the shared host pool (AG-26). In that case runs end in `error` before any rule is evaluated, and there is also no alert. |
| AG-24.3 | Closed | `ConcurrencyLimiter.run` races the work against a deadline, aborts the slot's signal and releases the slot in `finally` (`host.ts:558-611`). Lookup fetches use `AbortSignal.any` (`execute-signature.ts:354-356`). Four runs whose RPC calls never answer, plus a fifth squadron: the fifth gets its run once the four time out (host test "AG-24: runDeadlineMs ...", passes). Not counted: when the host's timeout record wins the shared `timeoutState`, cursors collected in that run are dropped (`host.ts:1677-1680` vs `runner.ts:1822-1850`). If RPC latency keeps every run over 30 s, the lookup never advances. |
| AG-24.4 | Closed, with a new defect (AG-25) | Pure pause writes the key and builds the view with `skipChainReads`. It takes no run slot and no agent budget (`host.ts:1478-1489`). The AG-24 pause test (4 hung runs, host pool 0/16) passes. Only a body that is exactly `{"paused":true}` can use the cached membership (`router.ts:83-87,311-315`). Unpause, `duties`, `runNow`, `PUT /policy`, `POST /policy/signatures` and `POST /agent` go through the live `requireSquadronMember` (`router.ts:282-305`), which never reads the cache. A member removed on chain 4 minutes ago can still pause, but only when the reserve is spent or upstream answers 503, and only until a live 403 evicts the cache entry. That is harmless. New: the pause reserve is one global bucket (AG-25). |
| AG-24.5 | Closed (stated bound partly inaccurate, not counted) | The per-run cap holds: every fetch goes through `budget.tryConsume` (`execute-signature.ts:564,599,615,658`), and a decided proposal costs 0 calls. The claim that an unrelated transaction always costs "1 primary call, 0 secondary, 0 ALT" is false for a stale proposal. In that case no signer set is passed, and Squads account slots loaded through an ALT are not checked (`execute-signature.ts:266-273`). A spam transaction carrying a Squads `vault_transaction_execute` with ALT-loaded accounts therefore costs 4 calls, and progress falls from 25 to 14 signatures per run (proof). Still bounded. |
| AG-11 | Closed | Every draft/active transition is recorded (`runner.ts:1391-1405`). A closed index last observed `draft`/`active` that is now stale, whose complete lookup finds no reject/cancel/execute, is stored as dead-stale and unblocks (`runner.ts:1314-1318`, `rules.ts:303-307`). An unobserved close is stored `rejected` and noted in `record.error`: "was unobserved before closure; treated as rejected for this episode (fail closed)" (`runner.ts:1320-1328,1418-1431`). The block ends when the rule passes or a new policy is signed (`rules.ts:816`). |

### AG-25 (Medium, new in round 6): two sessions drain the global pause membership reserve, and a cold member's pause then answers 503

Files: `apps/server/src/routes/agent/router.ts:320` (one process-wide key, `agent:pause:rpc-reserve`, 60 per window, charged before membership is known), `router.ts:350-359` (reserve spent and no cached membership: `503 MEMBERSHIP_UNAVAILABLE`).

Proof: `ag25-pause-reserve.test.ts`. Control: the victim passes the membership step. Attack: the victim gets `503 MEMBERSHIP_UNAVAILABLE` with upstream healthy and no upstream read attempted.

Input: two free wallets are members of two of the attacker's own multisigs (members are not counted by the `pause:denied` limiter). Each session sends 15 pure pauses per multisig (within the 15/30 per-session limits), 60 in total at the start of each 60 s window. For the rest of the window, a member who has not passed a member route in the last 300 s (for example one acting straight from a push alert) cannot pause any squadron on the host. Non-member sessions drain the reserve as well, about 10 each per window before `pause:denied` stops them. Round 5 had no such cap.

Smallest fix: key the reserve per `(multisig, session)` or per session, and charge it only after the local membership-free checks. Alternatively, charge the global reserve only for sessions without a cached membership, and never fail a pause solely because the reserve is spent. Fall through to the normal live read instead.

### AG-26 (Medium, new in round 6): the 600/min host RPC pool has no per-squadron share, so one outsider's squadron stops every other agent with no alert

Files: `apps/server/src/agent-host/runner/host.ts:485-530` (one fixed-window counter), `host.ts:1669,1696` (runs and audits of every squadron draw from it), `packages/agent/src/runner/runner.ts:1001,179-183` (run budget nested in the host pool, throws `RunRpcBudgetError`), `runner.ts:1821-1851` (error record, no notification).

Input: an outsider creates a multisig with about 13 free member wallets, adds an agent key and signs a policy. Each wallet sends `runNow` at 12 per minute (6 per squadron and session, `router.ts:176,256-257`) across two such multisigs, about 150 runs per minute. Each run costs at least 4 pool calls (the AG-24 pause test's count before `balances`); an own spammed closed proposal adds up to 54 lookup calls per run. Watcher bursts on the attacker's own multisig add runs and audits at the 5 s interval. Once the 600 calls are spent in a window, every other squadron's scheduled run records `status: "error"`, "Agent run RPC budget exhausted", proposes nothing, evaluates no rule and sends no alert. This repeats every window. Fail-closed for funds, but a real breach on a victim squadron is neither acted on nor alerted. Before round 6 the same load went to the upstream provider and did not stop other squadrons.

Smallest fix: give each squadron its own window share, for example max(pool / active squadrons, 1 run budget), and let `runNow` and watcher runs draw only from that squadron's share. Send a `policy.breach`-class alert when a squadron's runs fail on budget or deadline N times in a row.

### AG-27 (Low, new in round 6): a transient endpoint miss during the lookup now permanently classifies an executed proposal as rejected

Files: `apps/server/src/agent-host/runner/execute-signature.ts:608` (secondary `getTransaction` result `null`: `other`), `:619-620` (ALT `readVerified` failure: `other`), `:773` (the signature joins the checked prefix, and the cursor moves past it), `packages/agent/src/runner/runner.ts:1319-1322` (`not-found` with prior `approved` or no prior: a terminal `rejected` is appended and never looked up again).

Proof: `ag24-five-runs.test.ts`, third case: the secondary answers `result: null` for the real execute, and the lookup returns `not-found`.

Input: tranche 1 (#N) is approved and observed, then executed and closed before the next run (the AG-11 setting). The execute transaction carries the swap's ALT. During the run whose scan reaches it, one endpoint's `readVerified` of that ALT fails once, or the secondary briefly answers `null`. #N is then stored `rejected`, and tranche 2 is blocked as `rejected-episode` until the rule passes or a new policy is signed. Round 5 retried on the next run.

Smallest fix: return `error` (stop and keep the cursor before the signature) instead of `other` when a candidate passed the static pre-filter but the secondary fetch or the ALT read could not be completed.

COUNTS6 block=0 high=0 medium=2 low=1

## Fix round 7

The hosted agent on a server serves only operator-listed squadrons. All three findings from round 6 verification (AG-25 Medium, AG-26 Medium, AG-27 Low) are fixed at their root causes on branch `task/FIX-QA03C7`, each backed by offline regression tests (including ported round-6 reviewer proofs) that fail before the fix and pass after. Earlier report sections are untouched.

- **1. Operator allowlist `AGENT_SQUADRONS` (`apps/server/src/core/config.ts`, `core/agent.ts`, `ops/server.env.example`, `ops/entrypoint.sh`, `ops/README.md`, `src/core/README.md`):**
  - `loadConfig` parses `AGENT_SQUADRONS` as a comma-separated list of unique canonical 32-byte base58 Solana public keys, rejecting malformed keys, empty segments, and duplicates at start-up without echoing values (`Invalid server configuration: AGENT_SQUADRONS`).
  - When `AGENT_SQUADRONS` is empty or unset — even when `AGENT_KEY_SECRET` is configured — the agent host is active for **0** squadrons. `createServerAgentHost` prints one start-up line with the count only (`OpenSquadron agent host active for <n> squadron(s).`), never any squadron address or secret.
  - `AGENT_SQUADRONS` is documented in `apps/server/ops/server.env.example`, `apps/server/ops/README.md`, and `apps/server/src/core/README.md`, and stripped when blank by `apps/server/ops/entrypoint.sh`.

- **2. Allowlist checked FIRST at every agent entry point (`apps/server/src/routes/agent/router.ts`, `apps/server/src/agent-host/runner/host.ts`, `apps/server/src/core/app.ts`):**
  - Every HTTP agent and policy route (`GET/PUT /policy`, `GET /policy/pending`, `POST /policy/signatures`, `GET/POST/PATCH /agent`, `GET /agent/runs`, `GET /agent/runs/:runId`, `GET /agent/briefings`, `GET /agent/briefings/latest`, `GET /agent/briefings/:briefingId`) runs `requireOfferedSquadron` before any rate limiter, pause reserve, session lookup, database write, or outbound read. `apps/server/src/core/app.ts` also gates the pure-pause limiter exemption and MCP `readAgent` lookup on `agentHost.isOffered(multisig)` so unlisted pause requests never charge `agent:pause:*` or `pause:denied:*`.
  - Every `AgentHost` entry point (policy/agent/run/briefing methods, `runNow`, `auditSquadron`, `runBriefing`, `verifySquadron`, `start({ squadrons })`, `pollAll`, `enqueueWatcherEvent`, `handleWatcherEvent`) checks `allowedSquadrons` first; unlisted squadrons receive HTTP `404` with `{"error":{"code":"AGENT_NOT_OFFERED","message":"The hosted agent is not offered for this squadron on this server."}}` (identical whether or not the address exists on chain or on disk) and consume zero limiters, reserves, budgets, slots, DB writes, or outbound calls.

- **3. AG-25 (Medium) — Per-listed-squadron pause reserve and 300 s pause-only fallback (`apps/server/src/routes/agent/router.ts`):**
  - The pure-pause membership RPC reserve is keyed per listed squadron (`agent:pause:rpc-reserve:<multisig>`, `DEFAULT_PAUSE_RESERVED_RPC_BUDGET = 60` reads per listed squadron per `60_000` ms window), so members of one listed squadron cannot spend another listed squadron's reserve.
  - Pure pause (`{"paused":true}`) continues to answer with `200` while every other pool (all 4 global run slots, all run RPC shares, another listed squadron's pause reserve, shared anonymous public bucket) is exhausted.
  - Fallback to already-verified membership remains strictly for pure pause `{"paused":true}` and is hard-capped at `MAX_PAUSE_MEMBERSHIP_FRESHNESS_MS = 300_000` ms (300 s, default `300_000` ms), failing closed for unverified, expired, or 403-evicted callers.

- **4. AG-26 (Medium) — Per-listed-squadron run RPC share, per-squadron `runNow` rate, visible `"budget spent, next window"` state and alert (`apps/server/src/agent-host/runner/host.ts`, `apps/server/src/routes/agent/router.ts`, `packages/agent/src/runner/rules.ts`, `runner.ts`):**
  - The host background RPC pool (`DEFAULT_AGENT_HOST_RPC_BUDGET_PER_WINDOW = 600` calls per `60_000` ms window) is divided across listed squadrons so each listed squadron gets its own independent `WindowedRpcBudget` of `max(minShare, floor(pool / listedCount))` calls/window, with stated minimum `DEFAULT_MIN_SQUADRON_RPC_SHARE_PER_WINDOW = 120` calls/window (1 full run budget; e.g., 600 for 1 squadron, 300 each for 2, 200 for 3, 150 for 4, 120 each for 5+). One listed squadron's runs and audits cannot spend another squadron's share or end its run in error.
  - `PATCH /v1/squadrons/:multisig/agent` with `{"runNow":true}` enforces a per-listed-squadron rate (`DEFAULT_RUN_NOW_SQUADRON_RATE_MAX = 6` per squadron per `60_000` ms window across all member sessions, `AGENT_RUN_NOW_SQUADRON_RATE_MAX`), charged after `requireSquadronMember` so non-members cannot spend a squadron's `runNow` quota (in addition to the pre-membership `6` per `(squadron, session)` and `12` per `session` limits).
  - When a listed squadron's window share is spent, its run fails fast with zero wasted calls, records `status: "error"` with `"budget spent, next window at <ISO> (<used>/<max> RPC calls in window)."` in the append-only audit store (visible to members in `GET /v1/squadrons/:multisig/agent/runs`), and emits a non-silent `policy.breach` warning alert (`eventId: agent-budget-spent:<multisig>:<nextWindowAt>`, zero extra RPC reads).

- **5. AG-27 (Low) — Transient execute-read failures stay `"undecided"`, retry within budget, and report after 5 attempts (`apps/server/src/agent-host/runner/execute-signature.ts`, `packages/agent/src/runner/types.ts`, `rules.ts`, `store.ts`, `runner.ts`):**
  - `fetchConfirmedTransaction` distinguishes confirmed failed transactions (`meta.err !== null`) from missing/incomplete responses (`result: null`, `meta: null`, empty bytes). In `verifyCandidate`, a candidate that passes static pre-filtering and gets a `null`/error/slot-or-byte-mismatch on secondary, a `null` on primary while secondary has a transaction, or a failed ALT `readVerified` returns `{ state: "error" }` -> `{ status: "unfinished", transientError: true, cursor }` with the cursor strictly before that signature so the next run retries it.
  - `AgentRunner` stores ONLY positively verified outcomes (`vault_transaction_execute`, `proposal_reject`, `proposal_cancel` / `proposal_cancel_v2`, or AG-11 dead-stale `draft`/`active`) as terminal in `observedProposals`. Any transient failure or inconclusive `not-found` stays `"undecided"`, keeps the breach fail-closed (`lookup-unfinished`), increments `undecidedAttempts` on the persisted cursor, retries within budget on later runs, and reports after `DEFAULT_UNDECIDED_EXECUTE_MAX_RETRIES = 5` attempts (explicit note in `record.error` plus a `policy.breach` warning alert `undecided-execute:<multisig>:<index>`). After 5 attempts, background schedule/watcher ticks stop burning lookup RPC while remaining fail-closed, and an explicit `runNow` can still retry and unblock once verified.

- **Tests:**
  - Point 1: `FIX-QA03C7 point 1: AGENT_SQUADRONS validates canonical base58 public keys, rejects duplicates/malformed entries, serves none when empty or unset even with AGENT_KEY_SECRET, and prints count-only startup line` (`apps/server/src/core/agent.test.ts`); `entrypoint.sh strips blank server.env entries so loadConfig defaults apply safely` and `server.env.example documents every server variable with an empty value and one-line explanation` (`apps/server/ops/ops.test.ts`).
  - Point 2: `FIX-QA03C7 point 2: every agent route checks AGENT_SQUADRONS first, returns 404 AGENT_NOT_OFFERED without revealing existence, and 10,000 unlisted requests from many sessions leave listed pools, reserves and counters untouched with zero outbound calls` (`apps/server/src/routes/agent/agent.test.ts`); `FIX-QA03C7 point 2: AgentHost checks allowedSquadrons FIRST across schedule, watcher triggers, auditor, briefing duty, policy and run methods` (`apps/server/src/agent-host/runner/host.test.ts`); unlisted pure-pause check in `AG-21` (`apps/server/src/core/ag12-global-limiter.test.ts`).
  - Point 3 (AG-25): `AG-25 (ported round-6 reviewer proof): per-listed-squadron pause reserve isolates listed squadrons from each other, rejects unlisted with AGENT_NOT_OFFERED, and bounds verified-membership fallback to 300 s for pure pause only` (`apps/server/src/routes/agent/agent.test.ts`).
  - Point 4 (AG-26): `AG-26: per-listed-squadron run pool share isolates squadrons so one squadron's traffic cannot end another's run in error, and spending a squadron's share records 'budget spent, next window' and emits an alert` (`apps/server/src/agent-host/runner/host.test.ts`); `AG-26: runNow enforces a per-squadron rate across all member sessions (after membership) without letting outsiders spend it, and members see 'budget spent, next window' in GET /agent/runs` (`apps/server/src/routes/agent/agent.test.ts`).
  - Point 5 (AG-27): `AG-24 & AG-27 (ported round-6 reviewer proofs): 1,000-tx spam finishes incrementally, stale ALT spam stays bounded, and transient secondary null or ALT failure returns unfinished (never not-found) and recovers on retry` (`apps/server/src/agent-host/runner/host.test.ts`); `AG-27: transient lookup failure or inconclusive not-found stays undecided (never stored as terminal rejected), retries within budget, reports after 5 attempts, and unblocks once positively verified` (`packages/agent/src/runner/runner.test.ts`).
