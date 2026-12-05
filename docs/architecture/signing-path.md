# Signing path

This page states what a device checks before it lets a person sign, and why.

## The trust rule

> A device signs only what it decoded itself from accounts read from two independent RPC endpoints. No server holds a user key. The agent's key can propose and nothing else, enforced by the Squads program.

## Why the device decodes

A Squads approve does not commit to the content of the proposal. Whoever serves the VaultTransaction account therefore decides what the signer sees. If a single server or a single RPC endpoint supplied that account, a compromised one could show one proposal and collect an approval for another. So the device reads the accounts from two independent endpoints, compares them byte for byte, decodes them itself, and builds the transaction to sign itself.

## Two endpoints

- The signing-path pair is a public Solana endpoint and the server's RPC proxy by default. A user-set RPC replaces the public endpoint. The two must be different hosts.
- Read-path data (valuations, lists, positions) comes through one endpoint and is never used to decide what a signature authorises.
- A multisig keeps working with only an RPC URL.

## Order of checks before hold-to-confirm unlocks

The order is the same in every client.

1. The Multisig, Proposal and VaultTransaction accounts, and every lookup table they name, are read from both endpoints. The bytes match.
2. The Squads addresses (multisig, transaction, proposal, vault, ephemeral signers) are derived locally and match.
3. The inner message is decoded from the VaultTransaction account and shown from the wording table. An instruction no decoder knows is shown raw and flagged `UNKNOWN_PROGRAM`.
4. The transaction to sign is built on the device. It holds only compute-budget instructions, the one Squads instruction for the action and, for an execute, the venue's permissionless prelude.
5. For an execute, the real `vault_transaction_execute` is simulated on the device's RPC and must pass.

A mismatch in step 1 or 2, or a failure in step 5, is a Stop that cannot be acknowledged. A pre-approval simulation tagged "Simulated as vault" that the execute simulation contradicts is a warning that needs acknowledgement.

Every signature goes through hold-to-confirm.

## Prepared transactions

A prepared transaction is checked before the wallet opens: canonical decode and byte-exact re-encode, size at most 1,232 bytes, fee payer and required signers equal to the connected key, an instruction allow-list for the stated purpose, and address re-derivation.

## Two simulations

- Before approval, the inner message runs as the vault inside a top-level envelope and is tagged "Simulated as vault".
- Once a proposal is approved and unlocked, the real execute is simulated and gates the execute button. Only that run sees refusals that arise inside a cross-program call and the time lock.

## Squads rules every client keeps

- Create and proposal go in one transaction when they fit; otherwise two transactions or the buffer path.
- On an index collision the client re-reads the transaction index, re-derives the addresses, recompiles and retries.
- Cancel uses `proposal_cancel_v2`.
- Approve and execute are two transactions whenever the time lock is above zero.
- Removing a member does not cancel what that member approved and does not revoke spending limits naming that key. The remove flow says so.
- Executing a change of members, threshold or time lock makes every pending proposal stale. The interface says so before such a proposal is created.

## What holds a key

- Web and phones: no key. Signing goes to the user's wallet.
- Server: no user key. It may hold one agent key per squadron, encrypted at rest, with the Initiate permission only.
- MCP and chat clients: never a user key. A proposal made through them goes through the agent and its guard.

## State of the code

The packages that implement the checks are built: `packages/solana` (two-endpoint reads), `packages/decode` (decoding), `packages/squads` (transaction builders) and `packages/txcheck` (the check before the wallet opens). The web sign screen (`apps/web/src/features/sign`) runs them. Android implements two-endpoint reads, decoding and a check before the wallet opens in `apps/android/chaincore` and `apps/android/app/src/main/kotlin/com/opensquadron/app/feature/sign`, with no sign screen in its build yet. Review reports: [core](../security-review/core.md), [Android](../security-review/android.md), [agent](../security-review/agent.md), [web sign follow-up](../security-review/web-sign-followup.md).
