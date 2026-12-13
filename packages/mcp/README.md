# Connect an assistant to OpenSquadron

OpenSquadron uses the Model Context Protocol (MCP). Choose the connection your assistant supports.

| What you want | Connection | Access |
| --- | --- | --- |
| Explore a saved squadron on this computer | [Start a local process](#start-a-local-process) | Nine offline reads over standard input and output |
| Use the same recording with a local HTTP client | [Start a local listener](#start-a-local-listener) | Nine offline reads with a private bearer token |
| Ask about a squadron you belong to | [Pair with your wallet](#pair-with-your-wallet) | Hosted reads and drafts for your review |

## Try the offline example

Open a terminal in the repository root with Node 24 and npm. Install the locked dependencies once and check that the reader works.

```sh
npm ci --ignore-scripts
node packages/mcp/src/local/cli.ts --list
```

Look for `13 tools · 9 available for reading` and `Offline example · Operations treasury`. The reader uses a saved squadron with its original observation times. It needs no wallet or RPC connection. It rejects the three draft tools and `submit_proposal` even if they appear in the list.

### Start a local process

Choose **stdio** in a client that can start a process. Get the full path to the reader from the repository root.

```sh
node -p "require('node:path').resolve('packages/mcp/src/local/cli.ts')"
```

Use `node` as the command. Enter two separate arguments, the full path printed above and `--stdio`. Save the connection and let the client start the process. No token is needed. Closing the connection stops the reader.

### Use Claude Code

Run the offline setup above first. In the same repository, register a private connection for this project. Use a different name if you already have a connection called `opensquadron-demo`.

```sh
reader="$(node -p "require('node:path').resolve('packages/mcp/src/local/cli.ts')")"
claude mcp add --transport stdio --scope local opensquadron-demo -- node "$reader" --stdio
claude mcp get opensquadron-demo
```

Look for **Connected**. In a Claude Code session in this project, use `/mcp` to inspect the connection. Try “Use opensquadron-demo to list the saved squadron, then explain proposal 6.” Check that the answer identifies a recorded example. The settings stay local to the current project. The reader uses no wallet or hosted token. Review what your assistant will receive before connecting it to a data source.

To remove just this example, run the following from the same directory.

```sh
claude mcp remove --scope local opensquadron-demo
```

If setup fails, confirm that the client can find Node 24 and that the printed reader path belongs to this checkout. Re-register after moving the repository. The [Claude Code MCP guide](https://code.claude.com/docs/en/mcp) covers connection scopes and server status.

### Start a local listener

For **Streamable HTTP**, use an assistant running on this computer that accepts a bearer token. Open a foreground terminal and run the command from **AI apps → Local preview**.

```sh
node packages/mcp/src/local/cli.ts --http --port 8787
```

1. Enter `http://127.0.0.1:8787/mcp` as the server URL.
2. Paste the private token shown once in the terminal into the client's bearer token field. Keep it out of chat, commands and logs.
3. Keep the terminal open while connected. Press Ctrl+C to stop the listener. A new interactive start generates a fresh token.

If the port is busy, replace `--port 8787` with `--port 0` and use the address printed at startup. Automatic token generation requires a supported foreground Unix terminal. For other terminals or unattended use, choose stdio or supply `OPENSQUADRON_MCP_TOKEN` through a secret manager. See [local reader setup](src/local/README.md) for token requirements and custom read services.

### Check the connection

Ask “List the saved squadron and summarize its pending proposals.” Look for **Offline example · Operations treasury** in the result. Two more requests exercise the saved analysis.

- “Explain proposal 6 in the saved squadron.”
- “Show the recorded SOL hedge preview at 36.4%.”

Other proposal analyses and hedge targets are unavailable offline. The cards show recorded values and cannot open a live proposal.

## Pair with your wallet

For ChatGPT, see the [connection checklist](../../docs/gates/mcp1.md) for setup, expected tools, example prompts and card checks. For another OAuth client with Streamable HTTP, use the same verified server address and complete the authorization in your browser.

Use a trusted assistant that supports remote Streamable HTTP, dynamic OAuth client registration and the authorization code flow with PKCE S256. Your wallet must support signing messages through Wallet Standard.

1. In OpenSquadron, open **AI apps → With wallet**. Copy the **Server address** ending in `/mcp`. Add it as a server in your assistant and start connecting.
2. On **Connect to OpenSquadron**, check the server origin, requesting app, client ID and requested permissions. Choose your member wallet. Enter the squadron’s public multisig address in **Squadron address**. Leave the vault address out.
3. Choose **Connect wallet and sign in**. Verify the app ID, wallet, squadron and permissions in the sign-in message. Sign only that message. Never enter your recovery phrase or private keys.
4. Return to the assistant and ask “Which squadron can you read?” Each authorization covers one squadron. The service checks current membership.

**Read** lets the assistant read the authorized squadron and prepare transfer, swap and perpetual order drafts. The built-in server returns a review link that expires within five minutes. Open it in OpenSquadron. Check current details and use your wallet to create a proposal.

**Propose** (`write`) requires an active agent with permission only to initiate proposals. A host that supports agent submission can send an eligible draft to that agent after you confirm it. If this permission is unavailable, reconnect requesting Read alone. Signing in creates no proposal. Members vote and execute separately.

If there is no verified server address, check the server in **Settings** with your operator. Local preview and RPC access remain available. For self-hosting, see [server configuration](../../apps/server/src/core/README.md#connected-apps) and [wallet authorization](../../apps/server/src/mcp-host/auth/README.md).

### Who controls each key?

| Credential | Where it belongs | What it does |
| --- | --- | --- |
| Member wallet | Your wallet app | Signs the scoped sign-in message and, separately, any on-chain action you review. |
| Hosted grant | The connected OAuth client | Lets the app call permitted tools for the selected squadron while access remains valid. |
| Agent key | Operator-managed key store | Proposes for an enrolled squadron when authorized. Give it **Initiate** only. Member votes and execution stay separate. |
| Local listener token | The local client’s bearer token setting | Reads the listener’s example data. Closing that listener ends the connection. |

Keep wallet recovery phrases, agent secrets and bearer tokens out of chat. A member sign-in does not enroll an agent. A local reader needs no hosted agent. On the standard hosted server, a draft opens a wallet review. Inspect the named squadron, vault, exact amounts, recipients, expiry and simulation before proceeding. If the link has expired, request a new draft and review it again.

### End hosted access

Open **AI apps** with the same wallet and choose **Sign in** to manage access. Under **Paired apps**, check the app name and client ID. Hold **Remove** until the row disappears. This ends that app’s access across every squadron for this wallet. **Sign out** only closes your management session.
