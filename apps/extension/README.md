# OpenSquadron Companion

The companion lets one site request a proposal from a vault. The web app stays in a separate tab and handles all review, wallet approval and submission. The companion sees only the selected vault’s public address, one site origin, unsigned request bytes and the resulting proposal number and state. A site can retain information that a person has already shared.

See the [external app guide](../../docs/integrations/README.md) for mobile setup, upgrades, troubleshooting and a [site adapter](../../docs/integrations/vault-app.mjs) that receives proposal receipts.

## Local installation for review

1. In Chromium 116 or later, open the extensions management page. In a development profile, enable Developer mode, choose **Load unpacked** and select the reviewed `companion` folder. If you received a review archive, compare its SHA-256 with the hash from the reviewer before extracting it. No wallet keys or sign-in are needed to install.
2. Open the Apps section in a squadron on `https://app.opensquadron.com`. Pick a mainnet vault. Check the exact site name before opening it with the companion.
3. In the new site tab, open the companion from the browser toolbar. Compare the site and full vault address, then choose **Share vault address**. In the site’s own wallet list choose OpenSquadron.
4. A transaction request returns to Apps for review. Check the decoded actions and simulation. You may decline or create a proposal. Voting and execution are separate steps.
5. Disconnect from Apps or the toolbar. Closing either tab, leaving Apps, reloading the site, changing the account, expiry or losing the service worker also ends the session. If the website reports an error after review, [check the result in Apps](../../docs/integrations/README.md#if-the-website-reports-an-error) before trying again.

This build is for review. There is no Chrome Web Store listing. The included public development manifest key gives the unpacked companion a stable ID. A store release will need its own publisher-controlled key and matching client ID. Self-hosted builds must deliberately change the allowed review origin in both the manifest and policy, and update the client configuration.

## Compatibility

The browser grants [temporary access to the active tab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) on a toolbar action. Only the [explicitly allowed review host](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable) may initiate a connection. The extension asks for no host list, persistent storage, clipboard or browsing history. It runs no site scripts before permission. A redirect to another origin requires a new connection.

Sites must discover [Wallet Standard](https://github.com/wallet-standard/wallet-standard) wallets dynamically. Apps reviews one unsigned legacy or v0 transaction with the selected vault as its sole required signer. Additional signers, existing signatures and unsupported account lookups are refused. One transaction can contain several SOL or checked token payments. Review every recipient and the total for each asset. Repeated payments count separately. Requests containing multiple transactions, personal messages, arbitrary signatures and direct execution are unavailable.

A v0 payment may refer to up to four address lookup tables, with at most 64 accounts in all. Open **lookup tables verified** to inspect the original message hash, table addresses, indices, permissions and resolved keys. Two independent RPC providers must agree on fresh table data. A missing, deactivated or changed table stops the entire request. If an address is still activating, wait for the next slot and review again.

The current companion timestamps each request. Use this build with the matching web app. The web app supports transfers and verified Jupiter exact-input swaps on supported 1DEX, Byreal and Raydium CLMM routes. For swaps it checks up to four address lookup tables and eight instructions. Choose **Check route** to send the vault, token pair, sell amount and slippage to Jupiter. A fresh quote never replaces the site’s original route or minimum. A swap request gives you up to 90 seconds to sign, and its price check expires after 30 seconds.

If the route changes or the site supplies fee instructions outside the swap, **Decline and start separate swap** ends the connection and opens an editable draft. Only verified vault, asset, amount and slippage details carry over. The new route and minimum need a fresh review. The original site receives no result for that draft.

On desktop, `opensquadron:proposeTransaction` returns a one-element array containing `{ status, index }`. The status is `submitted` or `pending` and the index is a decimal string. The native apps return one object with an additional proposal address. Standard Solana signing methods cannot return a proposal as a signature. They reject with the status and proposal number after a handoff. Some sites will show that rejection as an error even when the proposal was created. Check OpenSquadron before trying again.

## Reproduce the checks

With the repository’s development dependencies, Playwright Chromium, OpenSSL and Python 3 installed, run the following from this directory.

```sh
work=$(mktemp -d)
python3 package.py "$work/companion.zip"
python3 -m zipfile -e "$work/companion.zip" "$work/unpacked"
OSQ_COMPANION_DIRECTORY="$work/unpacked" node --test --test-concurrency=1 tests/*.test.mjs
```

The tests compare every unpacked file with its source and use isolated Chromium profiles, a local site, and intercepted review documents. A real toolbar action grants access to that tab. An inactive tab loads the packaged popup so Playwright can check its contents. A [standalone local payment site](../../docs/integrations/README.md#reproduce-without-a-wallet-or-live-website) discovers the companion from the Wallet Standard registry after sharing. It exercises both decline and submission of four payments from one v0 request, including a repeat. Its build contains the unsigned request and site labels. Lookup account data comes from the separate local bank. The swap review tests check pending and confirmed proposals, disconnection and a declined swap.

The end-to-end review uses the development build of OpenSquadron and a throwaway Wallet Standard member. Only the local bank receives a signed packet. The tests inspect its exact instructions and signature and verify the site receives only the proposal status and number. They also cover four payments to three recipients in one proposal with and without lookups, a table closing during review, rejection of multiple transactions, a changed vault, decline, disconnect, two-table swaps, a separate draft, withdrawal while signing and disagreement between the two network providers. No real wallet, funds, external dApp or mainnet service participates. Compatibility with live sites needs separate testing.
