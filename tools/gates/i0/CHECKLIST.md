# Physical iPhone wallet check · O-19a

**The offline file cannot sign.** This checklist is for a future, separately authorized device run. Never upload the file or disable its restrictions to turn it into a live test. An ordinary native TestFlight approval has its own [O-19b checklist](../../../apps/ios/integration/DEVICE.md).

## Before any prompt

- [ ] Confirm approval for the designated rehearsal network and squad, the exact proposed effects, the fees and each wallet action. Execution can move assets. Use separate eligible proposals for each execution and vote so a prior success cannot invalidate the next attempt.
- [ ] Confirm F-06c membership independently on two current RPC views. Check the intended iPhone wallet public key, Vote or Execute permission as appropriate, and the network, proposal state, transaction, vault, destinations, mint, time lock and any lookup tables. Stop on disagreement, unsupported effects or missing permissions.
- [ ] Require a separately reviewed HTTPS origin and pinned return path, fresh encrypted session and a single outstanding, short-lived request bound to the wallet, member, proposal and network. Reject pasted transactions, arbitrary targets and server-selected bytes. Rebuild and simulate the exact intended request independently before sending any wallet prompt.
- [ ] Use only the wallet's sign-only route with an explicit review. Check the actual encoded URL against the configured limit. If over, stop before opening the wallet. Record the size and stage. A size refusal is a useful result. Avoid retries, alternate schemes and automatic splitting.

## For each wallet

Test both Phantom and Solflare on the designated iPhone. Record iOS, browser and wallet versions. Check one legacy approval and one eligible version 0 execution for each. Stop immediately if any check fails.

1. Verify the approved HTTPS origin and the wallet account in person. Compare transaction effects and fees. Decline a control request and confirm that nothing was sent. Allow a stale return to expire and confirm it cannot revive the review.
2. With fresh authorization, confirm the exact operation once. Require an authenticated, single-use return from the expected wallet. Reject duplicate fields, mismatched routes, unexpected signers, modified bytes and invalid signatures. Discard a response if the member or network changes.
3. Refresh both endpoint views and check lifetime, eligibility and simulation before any separately authorized submission. Track the original signature until a conclusive result. Never repeat a request with an uncertain outcome.
4. Confirm the expected finalized approval or execution and signer independently on the intended network. A wallet return alone does not establish submission or finality.

| Wallet | Operation | Transaction bytes | URL characters | Stage reached | Verified result |
| --- | --- | --- | --- | --- | --- |
| Phantom | Legacy approval | | | | |
| Phantom | Version 0 execution | | | | |
| Solflare | Legacy approval | | | | |
| Solflare | Version 0 execution | | | | |

If authorized, retain only the public transaction reference or the failing size and stage in the private evidence record. Review any consented recording before sharing. Exclude full request and callback URLs, raw transaction bytes, session material, secrets, wallet prompts, biometric screens and personal balances. Never substitute the synthetic estimates for a physical result.
