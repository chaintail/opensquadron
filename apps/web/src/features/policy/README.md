# S23 Policy

The public route is `/s/:multisig/policy`. A pending version appears above the rules currently in force. The page compares the proposed changes against the active version and lets readers expand the unchanged rules, full signer keys, expiry and hash. People can inspect the stored version without connecting a wallet.

## Public reads

The page reads `/policy`, `/policy/pending` and `/agent` together from the selected server under `/v1/squadrons/:multisig`. Each endpoint has its own missing-record code. Other 404s, network failures, invalid schemas, unverifiable primary signatures, conflicting versions or mismatched signer counts stop authorization. A previous trusted read can appear under “Last verified rules” without current pass marks or actions.

A policy hash covers the canonical policy body. The primary signature also covers the squadron and version. The server exposes the extra signers and threshold counts without their signature bytes, so the page labels that evidence as a server report. If an agent has a prior run, only an existing member grant can fetch it. The run contains a policy hash and no version, so the display can identify an exact match or a different policy.

The active rule checks use the squadron and risk hooks. Balance labels use pinned mint addresses and decimal precision. Live reads verify the account and mint owners against supported token programs. A conflicting symbol cannot establish stablecoin status.

## Active policy checks for trades

Trade callers can use `readActivePolicy(serverUrl, multisig, snapshot, signal, network)` with fresh paired membership data. The result is the verified active version or null for a confirmed absence. Unknown service state, a missing approval for a multi-vote squadron, a suspended version, a failed verification or a rollback blocks the request. The caller also compares the returned version and hash against the reviewed version.

`knownPolicy(multisig, network)` returns a local reference containing only the last active version and its hash. This reference prevents a later missing or changed record from silently replacing a known policy. It cannot authorize a trade. Browser storage restrictions can limit this memory to the current tab. A new device has no local history.

## Member authorization

1. A human voter edits the rules or selects a pending version. The first hold signs in for member services if needed. The member session limits its bearer credential to an approved origin and the matching wallet.
2. A separate action opens review of the exact diff, wallet, squadron, threshold, network, hash and signed message. One more hold authorizes this policy. A released hold, rejected wallet request or changed wallet cannot send the policy.
3. The client verifies both RPC networks, checks matching Squads account bytes and reads the current policy state before the wallet opens. It verifies the returned signature locally and repeats the paired checks after the wallet returns.
4. A new version uses authenticated `PUT /policy`. A co-signature uses authenticated `POST /policy/signatures` with only the hash, signer and signature. After a response the client reads the active and pending records again. A successful PUT can still be awaiting signatures. A changed response or uncertain delivery requires a refresh before another attempt.

## Offline checks

Run the focused checks from the repository root, using the project job wrapper.

    node --test apps/web/src/features/policy/*.test.ts
    node node_modules/@playwright/test/cli.js test --config=apps/web/src/features/policy/tests/playwright.config.ts --workers=1

The isolated Vite page at `/src/features/policy/tests/harness.html?state=pending&actor=treasurer` renders the co-signature review path. Other useful states include `default`, `empty`, `single`, `watch`, `expired`, `unverified`, `custom` and `unavailable`. The test wallet signs local messages with deterministic test keys. A local HTTP fixture answers the paired RPC calls, verifies the two separate wallet messages, and persists only synthetic policies across a `keep=1` test reload. These checks cover the browser contract and exclude live wallets and deployed services.
