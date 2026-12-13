# Connect a vault to another app

Open **Apps** in a squadron and check the vault number and address. Sharing the address reveals public balances and activity. Only a member with **Propose** permission can create a proposal. Review the decoded instructions, amounts, recipients and simulation in OpenSquadron before confirming with your member wallet. Voting and execution are separate.

## If the website reports an error

**Pause before retrying.** A site expecting a signature can show an error even when a proposal exists. If the site got no reply, the outcome is unknown. Check OpenSquadron with the same member wallet, mainnet squadron and vault. You don’t need to connect the site again.

- **Desktop companion** — Go back to **Apps** in the original OpenSquadron tab. If the site is still connected, choose **Disconnect** there. Keep your member wallet connected. **Open proposal #…** opens the proposal that was created. For an unconfirmed request, choose **Check payment in Import** or **Check swap status**, then **Check status**.
- **Android on Seeker** — Use **End visit** to return to **Apps**. Choose **View proposal** to check and open the exact proposal. If confirmation is pending, choose **Check Send** or **Check Swap**. Tap **Check status** if it’s still pending. If verification fails, use **View proposals**.

Compare the vault, recipients, amounts and swap terms. Check votes and execution separately. A pending number is only a reference for checking. Even confirmed proposal creation doesn’t mean a payment or swap went through.

Apps can show the latest result for up to 15 minutes from submission, even after site access ends. It can disappear sooner if you change wallets, squadrons or vaults, reload or close the desktop tab, or Android stops the app. **Dismiss** on desktop and **Hide** on Android remove a reminder. Disconnecting ends site access. None of these actions cancels a proposal.

**If the result is missing or your version is older**, look for a saved submission in **Import transaction** or **Swap** on desktop, or **Send** or **Swap** on Android. A saved record can outlast the reminder and may belong to another request. Check the details before relying on it. Review **Proposals** and your member wallet’s activity too. If you still can’t tell what happened, avoid submitting again.

## Which path works?

| Surface | How to connect | What can reach review |
| --- | --- | --- |
| Desktop Chrome with the companion | Choose **Open with companion**, then allow the site from the toolbar | Supported transfers and Jupiter swaps |
| Web without the companion | Visit separately. Use **Import transaction** if the site can export unsigned bytes | SOL and checked token transfers. The site gets no connection or receipt |
| Android or iPhone | Use the built-in **Apps** tab, then the site’s wallet menu | Supported transfers and Jupiter swaps on builds with site swap review. Older iPhone builds support transfers only |

Jupiter, Kamino and Orca are shortcuts. Our tests use local documents. Live site compatibility is unverified. A fixed wallet list, login signature or instant settlement requirement can block a site. Sites cannot request lending, liquidity provision, arbitrary programs or multiple transactions together. Several payments can fit in a single transaction on supported builds.

### Desktop installation and first connection

1. Use Chrome 116 or later. This build has no store listing. Use the [reviewed folder](../../apps/extension/companion/) or verify an archive’s SHA-256 against a trusted digest before extracting it. Never install a copy offered by the requesting site.
2. In `chrome://extensions`, enable Developer mode, choose **Load unpacked** and select the folder containing `manifest.json`. Keep it in place. The development ID `bchnjafljcaeaampbhabfhmgknfhflmp` alone cannot authenticate a build. [Chrome installation guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world)
3. Open **Apps** at `https://app.opensquadron.com` in its own tab. Only that origin works. Choose mainnet, two independent RPC providers and a member wallet with **Propose**. Check the vault. Choose a shortcut or enter a public HTTPS domain without a path, port or sign-in link.
4. Choose **Open with companion**. In the new site tab, open **OpenSquadron Companion** from Chrome’s Extensions menu. Compare the full origin and vault address, then choose **Share vault address**. The toolbar action grants [temporary tab access](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab).
5. Choose **OpenSquadron** in the site’s wallet list. Reopen the list if needed. Sites that only scan wallets on startup may miss the new entry. Return to Apps to review each request.

**Disconnect** from Apps or the toolbar. Use **Cancel** before sharing. The grant ends within 15 minutes, or sooner if either tab closes, the site reloads, you leave Apps, the member changes or the background worker stops. Reconnect after a redirect to a different origin.

**Upgrade or remove** after disconnecting and checking pending proposals. Replace unpacked files with a verified matching build and press **Reload** on the extension card, or choose **Remove**. Refresh Apps and close old site tabs. Missing **Open with companion**? Check the profile, enabled extension, origin and version. Self-hosting requires [matching configuration](../../apps/extension/README.md).

### Android and iPhone

Use the native **Apps** tab without a browser extension. Select a verified vault and open an HTTPS site. Choose **OpenSquadron** in its wallet list, check the site and address, then tap **Connect vault** on Android or **Connect this vault** under **Connect Vault N?** on iPhone. Viewers can share the public address. Connect an eligible member in OpenSquadron to propose.

Use **Disconnect** in the browser controls or close the website. On iPhone, tap the vault control for permissions. Finish or cancel an active review before reconnecting. Reloading the document ends its grant. Update the native app for new review features. On Android, update the system WebView provider if the browser is unavailable. The app checks [WebView support](https://developer.android.com/reference/androidx/webkit/WebViewFeature) for document-start scripts, web messages and separate profiles.

Revoking access cannot erase information already shared or undo a submitted proposal. The bridge never supplies the member’s wallet connection, signing keys or a transaction signature to the site. Public chain activity can still reveal who proposed an action. Never enter recovery words into a website.

## Build a compatible request

Supply **one fully unsigned legacy or v0 mainnet transaction**, at most 1,232 bytes, with the selected vault as fee payer and only required signer. Include the zeroed signature slot. Reject an oversized request in your client. The resulting proposal and mobile wallet handoff must also fit. Never split a request or retry it automatically.

### Which payments fit?

For the widest compatibility, send a single SOL transfer or a checked transfer between existing associated token accounts. Use static addresses. When several payments share a transaction, preserve the order and show every amount and recipient. A repeated payment counts again. Members vote on the entire proposal.

| Review surface | Payment limits in one request |
| --- | --- |
| Desktop companion or web import | SOL and checked token transfers can appear together. The review groups totals by mint and precision and shows each account and owner. Use a base SPL or Token-2022 mint. A canonical associated token account may carry `ImmutableOwner`. Matching associated token account creation and plain-text memos are supported. The transaction and proposal size checks determine how many payments fit. |
| Android Apps | One to four ordered payments. SOL and checked token transfers can appear together. Older builds may require a single payment or a single asset. Use canonical associated accounts for the vault and recipients. For a missing recipient account, place one six-account idempotent creation paid by the vault immediately before its first payment. Omit setup for an existing account. Use one to eight instructions. No memos. |
| iPhone Apps | On builds with multi-payment review, one to four ordered payments. SOL and checked token transfers can appear together. Use canonical associated accounts for the vault and recipients, one to eight instructions, and static read-only program addresses. No memos. Choose **Verify and review** and check every repeated payment. |

A request for several transfers still takes one call with one transaction. A site that makes separate signing calls cannot combine them into one proposal.

**On iPhone**, include one vault-funded, six-account creation instruction before the first payment to a missing recipient account. For an existing account, omit setup or use one idempotent creation. A token account owner may be writable only if the request also pays that owner directly in SOL.

**Check the iPhone wallet handoff separately.** OpenSquadron limits the complete encrypted request URL to 2,048 bytes by default for Phantom and Solflare. This app limit includes encoding and encryption. A transaction under 1,232 bytes can still exceed it. If the link is too large, tap **Check proposals on the web**. This opens the squadron’s history. No draft or signature goes with it. Check for an earlier submission. If none landed, rebuild and review the full proposal with a browser wallet. The app never splits the payments automatically.

**Token-2022 payments on web, Android and iPhone** require [TransferChecked](https://solana.com/developers/docs/tokens/basics/transfer-tokens) with the mint’s actual decimals. The only supported extension is [ImmutableOwner](https://solana.com/developers/docs/tokens/extensions/immutable-owner) on a canonical associated token account. The associated token program adds it automatically for Token-2022. The extension fixes the owner while that account exists. It cannot identify a person or prevent [account closure](https://solana.com/developers/docs/tokens/basics/close-account). A mint with transfer fees, hooks or any other extension is outside this payment flow.

- A site can request a transfer between two associated accounts with fixed owners. A missing recipient account needs a matching creation instruction. Check the new owner and rent before proposing.
- Web also accepts existing standard token accounts without extensions, even when the address differs from the owner’s associated account. The owner can change. Check both the token account address and the owner before approving and again before execution.
- On web, compare the exact amount, mint, decimals, token program, vault authority and recipient with the expected payment. A member opening the signing sheet gets fresh account checks from both providers. If account data changes during confirmation, review the proposal again. Decline unsupported requests. Never strip required token instructions or treat a token symbol as proof of identity.

**Address lookup tables** can shorten v0 requests on the web, Android and iPhone. Use up to four distinct active tables and at most 64 unique accounts in total. Use each selected address for an instruction, keep program IDs static, and avoid duplicate indices or aliases. The app resolves the tables through two providers. In web review, expand the lookup details and check the table, index, permissions and full address. Android stores the resolved addresses directly in the proposal. The web app does the same when they fit and can otherwise preserve the original lookup references. Both recheck the tables through signing. On iPhone, both providers must show each requested index as active. A stale or disagreeing read stops review. Allow newly added addresses to become active, then review again. For a closed, deactivated or changed table, request a fresh transaction and check all its addresses.

### Which swaps fit?

- Site swaps require a verified Jupiter ExactIn route. Only selected 1DEX, Byreal and Raydium CLMM layouts qualify. A matching venue name is insufficient. Use at most four address lookup tables and 64 total accounts. The route, accounts, amounts and minimum must pass fresh checks. On desktop, **Check route** sends the vault and quote inputs to Jupiter. Allow up to 90 seconds to sign from the request, with a 30-second price check.
- An extra compute budget instruction or route mismatch can lead to a separate swap offer. Declining and disconnecting ends the original request. An editable swap needs a new quote and review and gives the original site no receipt. If the site cannot export a supported request, use **Send** or **Swap** in OpenSquadron directly.

### Why an ordinary signing call fails

The [Wallet Standard registry](https://github.com/wallet-standard/wallet-standard/blob/master/packages/core/app/src/wallets.ts) can discover a vault. A [Solana PDA](https://solana.com/docs/core/pda) has no private key to produce the signatures a typical [adapter](https://github.com/solana-labs/wallet-standard/blob/master/packages/wallet-adapter/base/src/adapter.ts) expects.

| Call | Ordinary contract | OpenSquadron |
| --- | --- | --- |
| `standard:connect` | Connected accounts | One public vault account after consent. Silent connect returns none before consent |
| `solana:signTransaction` | [Signed bytes](https://github.com/solana-labs/wallet-standard/blob/master/packages/core/features/src/signTransaction.ts) | Can open proposal review. Rejects even after proposal creation |
| `solana:signAndSendTransaction` | [Transaction signature](https://github.com/solana-labs/wallet-standard/blob/master/packages/core/features/src/signAndSendTransaction.ts) | Same review and rejection. Never returns a signature |
| Multiple inputs, message signing or wallet sign-in | Batch or proof of control | Multiple transaction inputs refused. Message and sign-in features absent |

### Get a proposal receipt

Subscribe before the wallet menu opens to catch late registration. Use the [site adapter](vault-app.mjs) with `@wallet-standard/app`. Render the `{ wallet, account }` choices, discard drafts on account change and disable repeat actions while waiting.

```js
import { getWallets } from "@wallet-standard/app"
import { watchVaults, connectVault, requestProposal, disconnectVault } from "./vault-app.mjs"

// Bind these handlers to separate UI actions. Save the original account object.
export function mount(renderChoices) {
  return watchVaults(getWallets(), renderChoices) // call the returned function on unmount
}

export const onConnect = wallet => connectVault(wallet)
export const onDisconnect = wallet => disconnectVault(wallet)

export async function onReview(wallet, account, unsignedBytes) {
  try {
    const { status, index } = await requestProposal(wallet, account, unsignedBytes)
    return status === "pending"
      ? `Creation unconfirmed. Check request #${index} in OpenSquadron Apps.`
      : `Proposal #${index} created. Check votes and execution in OpenSquadron.`
  } catch {
    return "No receipt. Check Apps in OpenSquadron before trying again."
  }
}
```

Pass a serialized `Uint8Array`. The adapter calls `opensquadron:proposeTransaction` once. Desktop returns a one-element array containing `{ status, index }`. Mobile returns one object with an additional `proposal` address. The adapter exposes the two shared fields. Keep `index` as a decimal string. `submitted` means proposal creation was confirmed. `pending` means confirmation remains uncertain. Neither proves execution or payment. If the reply is missing or invalid, [direct the member to Apps](#if-the-website-reports-an-error) to check the outcome. Never retry automatically or fall back to signing.

### Reproduce without a wallet or live website

Run from the repository root with Node 24, Python 3, OpenSSL, development dependencies and Playwright Chromium already installed. These commands need no download, wallet connection, RPC account or API key.

```sh
work=$(mktemp -d)
python3 apps/extension/package.py "$work/companion.zip"
python3 -m zipfile -e "$work/companion.zip" "$work/unpacked"
node --test --test-concurrency=1 docs/integrations/*.test.mjs
node docs/integrations/build-payment-site.mjs "$work/payments.html"
OSQ_COMPANION_DIRECTORY="$work/unpacked" node --test --test-concurrency=1 \
  --test-name-pattern='standalone Wallet Standard payment client|proposal receipt for the exact two-lookup swap' \
  apps/extension/tests/review.test.mjs
```

The [sample client](payment-site.mjs) builds into a self-contained HTML file for inspection. It activates only at the isolated test origin `https://trade.example.test`. The Chromium tests build their own copy, serve it locally and load the packaged companion in a fresh profile. They compare the unpacked files to source. The page discovers the wallet through the public Wallet Standard registry after toolbar consent.

The sample requests **0.746913586 SOL** across four payments to three recipients, including a repeat. One test declines with no signature or receipt. Another creates one proposal after review, verifies the exact proposed instructions and displays the proposal number. All balances, tables, wallet and network replies are local test data. There is no execution. The separate swap cases check pending and confirmed receipts. Mobile JavaScript tests simulate native replies. These checks do not establish compatibility with a live site or a physical device.
