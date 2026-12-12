# OpenSquadron Companion

The companion lets one site request a proposal from a vault. The web app stays in a separate tab and handles all review, wallet approval and submission. The companion sees only the selected vault’s public address, one site origin, unsigned request bytes and the resulting proposal number and state. A site can retain information that a person has already shared.

## Local installation for review

1. In Chromium 116 or later, open the extensions management page. In a development profile, enable Developer mode, choose **Load unpacked** and select the reviewed `companion` folder. If you received a review archive, compare its SHA-256 with the hash from the reviewer before extracting it. No wallet keys or sign-in are needed to install.
2. Open the Apps section in a squadron on `https://app.opensquadron.com`. Pick a mainnet vault. Check the exact site name before opening it with the companion.
3. In the new site tab, open the companion from the browser toolbar. Compare the site and full vault address, then choose **Share vault address**. In the site’s own wallet list choose OpenSquadron.
4. A transaction request returns to Apps for review. Check the decoded actions and simulation. You may decline or create a proposal. Voting and execution are separate steps.
5. Disconnect from Apps or the toolbar. Closing either tab, leaving Apps, reloading the site, changing the account, expiry or losing the service worker also ends the session. Check proposal history before retrying a request that was interrupted.

This build is for review. There is no Chrome Web Store listing. The included public development manifest key gives the unpacked companion a stable ID. A store release will need its own publisher-controlled key and matching client ID. Self-hosted builds must deliberately change the allowed review origin in both the manifest and policy, and update the client configuration.

## Compatibility

The browser grants [temporary access to the active tab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) on a toolbar action. Only the [explicitly allowed review host](https://developer.chrome.com/docs/extensions/reference/manifest/externally-connectable) may initiate a connection. The extension asks for no host list, persistent storage, clipboard or browsing history. It runs no site scripts before permission. A redirect to another origin requires a new connection.

Sites must discover [Wallet Standard](https://github.com/wallet-standard/wallet-standard) wallets dynamically. Only one unsigned legacy or v0 transaction with the selected vault as its sole required signer can reach Import. Additional signers, existing signatures and unsupported account lookups are refused. Personal messages, arbitrary signatures, batches and direct execution are unavailable.

Using `opensquadron:proposeTransaction` returns one record with `status` of `submitted` or `pending` and a decimal-string `index`. Standard Solana signing methods cannot return a proposal as a signature. They reject with the status and proposal number after a handoff. Some sites will show that rejection as an error even when the proposal was created. Check OpenSquadron before trying again.

## Reproduce the checks

With the repository’s development dependencies, Playwright Chromium, OpenSSL and Python 3 installed, run the following from this directory.

```sh
node --test tests/*.test.mjs
python3 package.py /tmp/opensquadron-companion.zip
```

The checks use isolated Chromium profiles, a local site, and intercepted review documents. A real toolbar action grants access to that tab. An inactive tab loads the packaged popup so Playwright can check its contents.

The end-to-end review uses the development build of OpenSquadron and a throwaway Wallet Standard member. Only the local bank receives a signed packet. The tests inspect its exact instructions and signature and verify the site receives only the proposal status and number. They also cover a changed vault, decline, disconnect and disagreement between the two network providers. No real wallet, funds, external dApp or mainnet service participates. Compatibility with live sites needs separate testing.
