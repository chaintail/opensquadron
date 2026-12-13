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

Use a trusted assistant that supports remote Streamable HTTP, dynamic OAuth client registration and the authorization code flow with PKCE S256. Your wallet must support signing messages through Wallet Standard.

1. In OpenSquadron, open **AI apps → With wallet**. Copy the **Server address** ending in `/mcp`. Add it as a server in your assistant and start connecting.
2. On **Connect to OpenSquadron**, check the server origin, requesting app, client ID and requested permissions. Choose your member wallet. Enter the squadron’s public multisig address in **Squadron address**. Leave the vault address out.
3. Choose **Connect wallet and sign in**. Verify the app ID, wallet, squadron and permissions in the sign-in message. Sign only that message. Never enter your recovery phrase or private keys.
4. Return to the assistant and ask “Which squadron can you read?” Each authorization covers one squadron. The service checks current membership.

**Read** lets the assistant read the authorized squadron and prepare transfer, swap and perpetual order drafts. The built-in server returns a review link that expires within five minutes. Open it in OpenSquadron. Check current details and use your wallet to create a proposal.

**Propose** (`write`) requires an active agent with permission only to initiate proposals. A host that supports agent submission can send an eligible draft to that agent after you confirm it. If this permission is unavailable, reconnect requesting Read alone. Signing in creates no proposal. Members vote and execute separately.

If there is no verified server address, check the server in **Settings** with your operator. Local preview and RPC access remain available. For self-hosting, see [server configuration](../../apps/server/src/core/README.md#connected-apps) and [wallet authorization](../../apps/server/src/mcp-host/auth/README.md).

### End hosted access

Open **AI apps** with the same wallet and choose **Sign in** to manage access. Under **Paired apps**, check the app name and client ID. Hold **Remove** until the row disappears. This ends that app’s access across every squadron for this wallet. **Sign out** only closes your management session.
