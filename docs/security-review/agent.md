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
