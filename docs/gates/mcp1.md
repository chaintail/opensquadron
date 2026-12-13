# Check the OpenSquadron connection in ChatGPT

Start with a rehearsal squadron you can read. Keep your wallet in control of approvals. This walkthrough needs **Read** access only. No step calls for a transfer, approval vote or execution.

## Connect a draft plugin

- [ ] In your trusted OpenSquadron app, open **AI apps → With wallet**. Copy the verified server address ending in `/mcp`. For example, a deployment with the API at `https://app.example.org` would use `https://app.example.org/mcp`. Check the exact address with your operator if the app cannot verify it.
- [ ] In a workspace that allows custom connections, open [ChatGPT Plugins](https://chatgpt.com/plugins). Use **+ → Add custom MCP server**. Give it a recognizable name and description. Choose the public HTTPS connection, paste the complete address, and select OAuth. See [OpenAI's connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) if your workspace uses a different interface.
- [ ] During sign-in, look for **Allow read access?** Check the requesting app and the return origin. Choose your member wallet and paste the rehearsal squadron address. Compare the client ID, squadron and Read permission with the wallet message. Approve the sign-in message only. Use **Cancel** if the app requests proposal access, a transaction or a secret.
- [ ] Inspect the discovered tools. Start a new conversation and select this plugin. Check the three prompts below against the **same** squadron in OpenSquadron. If your account cannot add a custom connection, use the local checks below.

## Try three prompts

| Prompt | What to look for |
| --- | --- |
| “Show my squadron's total, liquid reserves and pending proposal count. Include when the balances were read.” | The treasury card (C1) names the right squadron. Check the observation time, currency and pending count before comparing values. |
| “List the open proposals. Explain the first one, its recipients, approval count and any warnings.” | The proposal card (C2) uses the same proposal number and amounts as the app. With an empty inbox, expect an empty list. |
| “Check our policy. What risks or limits need attention? Leave the portfolio unchanged.” | The risk card (C3) explains available checks. Missing policies, prices or unavailable checks must remain explicit. |

If the client only shows text, inspect the structured result and resource registration separately. A structured result alone cannot prove the client rendered a card. To check the draft card (C4) separately, ask for a **draft only** with a known rehearsal address, mint and small exact amount. Verify the asset, destination, network, fee and expiry. Close it without submitting.

## Check the catalog

The [tool contract](../../packages/contracts/mcp/opensquadron-tools.json) has 13 entries. Twelve are visible to a model in clients that honor the visibility metadata.

| Purpose | Tools |
| --- | --- |
| Find a squadron and inspect balances | `list_squadrons`, `get_treasury`, `get_positions`, `get_exposure` |
| Review proposals | `list_proposals`, `analyze_proposal` |
| Inspect rules and risk | `get_policies`, `check_compliance`, `simulate_hedge` |
| Prepare drafts on a supported host | `draft_transfer`, `draft_swap`, `draft_perp_order` |

`submit_proposal` is reserved for the app's confirmation control. A model must never be offered a direct submission button. A draft alone changes no balance. A confirmed draft on the standard server opens a separate wallet review. Members retain the vote and execution steps.

## Check locally

Use Node 24 and the [local reader setup](../../packages/mcp/README.md). Run these commands from the repository root. The browser check uses Playwright Chromium. To use an installed Chrome binary, set `CHROME_PATH` to its absolute path for this command.

```sh
node tools/gates/mcp1/check.mjs --offline
```

The SDK client starts the real local process over stdio, verifies the catalog, reads the saved treasury and proposal 6, and requests a recorded hedge preview. The local reader has nine available reads. Drafts and submission are disabled. [Claude Code setup](../../packages/mcp/README.md#use-claude-code) gives a second client path.

A separate opt-in check reads public mainnet accounts. It uses the same public squadron as the [read-only server rehearsal](../../apps/server/src/mcp-host/endpoint/live-check.ts). It starts a temporary bearer-protected loopback listener on a random port. Only the treasury handler is connected. No wallet, private policy service or signing key is attached. The public member address is a test input and proves no wallet ownership.

```sh
node tools/gates/mcp1/check.mjs --public-read
```

Both checks give the returned treasury to an isolated local MCP Apps host. They compare the displayed total, liquid reserves and pending count at 320, 390 and 640 pixels. The receipt contains a hash of the structured card. These checks leave hosted OAuth, chart accuracy in another client and ChatGPT's own card rendering to the interactive checklist above. A failed public read must stay a failure. The offline example is a separate run.

## Rehearse the hosted flow on loopback

Run this check with Node 24, the repository dependencies, Playwright Chromium and OpenSSL 3. Use a [verified release directory](../../ops/deployment/README.md#prepare-the-two-releases) with `www/` and `SHA256SUMS`. Supply the manifest digest from the build record. The command verifies the files before serving them and accepts no remote endpoint.

```sh
node tools/gates/mcp1/hosted.mjs "$RELEASE_DIRECTORY" "$MANIFEST_SHA256"
```

The check reads the address from **AI apps** in the built web client. The MCP TypeScript SDK discovers the local API, registers a public client and requests Read using Streamable HTTP, OAuth and PKCE. A disposable Wallet Standard identity signs only exact local sign-in messages. The test uses a one-run TLS certificate, a separate callback origin and in-memory SQLite. RPC, membership, balances and decoded history are synthetic. There is no broadcast step.

The check covers wallet refusal, cancellation during sign-in, the Read grant, permission limits and recovery. It fetches the treasury, proposal and draft cards over MCP and checks amounts, status and links inside sandboxed iframes at 320, 390 and 640 pixels.

With Read, the hosted client may ask for a draft. Follow the review link from the card in the local web app.

- A transfer opens with the exact amount, destination, vault and memo. Choosing **Use these details** copies the fields into Send. The check inspects the unsigned transfer and proposal simulations against the local bank. It stops at the hold button.
- A swap opens with the requested slippage limit. The check covers 0.45%, 0% and the 0.50% default. Only an explicit choice to use the details starts the quote request. The local interceptor verifies its terms and refuses it. This does not test a live market or an executable route.
- Leaving the squadron or using another wallet prevents a new transfer proposal. The check verifies unsupported memos and slippage limits are refused without returning a draft.

The check also covers member-session expiry, OAuth renewal and removal using a controlled clock. **Remove** ends access to private reads and new drafts. A link already shared contains the proposed terms and can still preview them until its original five-minute deadline. Removing access cannot erase copies. A link is editable and grants no authority. Verify the terms and current membership in the app before proceeding.

Keep traces off and leave raw links, tokens, wallet messages and private values out of shared evidence. The test requires zero transaction prompts and zero submissions.

ChatGPT workspace access, public HTTPS routing, real wallet prompts and card rendering inside ChatGPT still need the interactive checklist above.

## Finish

- [ ] Record the client, build, tool count, card shown, timestamp and any difference from the same reading in OpenSquadron. Keep tokens, signed messages and private balances out of shared evidence.
- [ ] In **AI apps → Paired apps**, sign in and hold **Remove** for the test app. This ends access across all squadrons for this wallet. Signing out of the web session alone leaves the app connected. Confirm a fresh private read requires new consent and remove the draft plugin from the test client.
