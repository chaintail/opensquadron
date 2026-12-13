# Local MCP reader

[Connect an assistant](../../README.md) covers both local setup and wallet pairing. The local reader uses the saved OpenSquadron example. It makes no requests for wallet access or current market data.

From the repository root with Node 24 and npm, install the locked dependencies and check the tool list.

```sh
npm ci --ignore-scripts
node packages/mcp/src/local/cli.ts --list
```

The listing includes 13 tool names. Nine can read the example. The server refuses all three drafts and submission before calling a handler. The recorded proposal analysis is for index `6`. The recorded hedge preview is for `SOL` at `36.4` percent. The offline cards use `urn:opensquadron:example:…` identifiers and their original observation times. No identifier opens a live account.

## Choose a transport

**Standard input and output** works when the client can start a process. Set its command to `node`, then give it the absolute path to `packages/mcp/src/local/cli.ts` and `--stdio` as separate arguments. No bearer token is needed. The process stops when the client closes its input.

**Local HTTP** works when the client can set a bearer token on a Streamable HTTP connection. Run this in a foreground terminal.

```sh
node packages/mcp/src/local/cli.ts --http --port 8787
```

Use `http://127.0.0.1:8787/mcp`. Paste the private token shown once in the terminal into your client's bearer-token field. Keep the terminal open. Press Ctrl+C to end access. A new interactive start generates a different token. Use `--port 0` to choose an available port and read the address from the startup message.

## Unattended use

Supply `OPENSQUADRON_MCP_TOKEN` to the process through your secret manager. Use a random token, for example 32 random bytes encoded as 64 hexadecimal characters. The server accepts 32 to 1024 bearer-token characters without spaces. It never prints a supplied token. To rotate it, stop the listener, replace the credential for both processes and start again. Keep secrets out of command arguments, configuration files, chat and logs.

Automatic generation requires a foreground terminal with a controlling TTY on a supported Unix host, a loopback bind and no additional origin. A background service, captured output or unsupported terminal requires the environment variable. Standard input and output remain an option without a token.

The HTTP listener verifies the bearer token, host and optional origin on every POST. It accepts one JSON message of up to 64 KiB at `/mcp`. Requests use `Content-Type: application/json` and `Accept: application/json, text/event-stream`. A session ID is unnecessary. The listener has no TLS or OAuth flow. Keep it on loopback. For an existing trusted TLS proxy, `--origin` adds one exact origin and host. `--host` accepts a local IP address or `localhost`.

## Custom read service

The server-only `@opensquadron/mcp/server` export provides `createLocalHost`, `serveLocalStdio` and `startLocalHttp`. A host takes validated tool handlers, a public member address and a membership reader. Calls naming a squadron check membership before dispatch. The `list_squadrons` handler must restrict its own output to the configured member. The member address alone proves no wallet ownership, and every holder of a listener's bearer token shares the same identity. Use the hosted OAuth service for separate user permissions and revocation.

The CLI always reads the bundled recording. `--member` selects a public address from that recording. A custom application must supply its own read handlers for live data. Keep a dated observation, price sources and any missing coverage visible. The local permission boundary still excludes proposal preparation and submission.
