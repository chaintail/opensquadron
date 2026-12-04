# MCP local mode

Run the OpenSquadron MCP tools on your own machine, with no OAuth server and no wallet sign-in.
Local mode serves the same 13 tools as the hosted endpoint, for the read scope only. It reads the
stored squadron, so it needs no RPC URL and no key. Drafting and submitting proposals are not
available here: a proposal is only ever created from the hosted endpoint or signed in the app.

## List the tools

From a fresh clone (Node 24, see `.nvmrc`):

```
npm ci
node packages/mcp/src/local/cli.ts --list
```

The command prints the 13 tools and the stored squadron they answer for.

## Connect a client over stdio

The client starts the process and talks on stdin and stdout. Logs go to stderr.

```json
{
  "mcpServers": {
    "opensquadron": {
      "command": "node",
      "args": ["packages/mcp/src/local/cli.ts", "--stdio"]
    }
  }
}
```

Use an absolute path to the script, or set the client's working directory to the repository root.

## Connect a client over HTTP with a bearer token

```
OPENSQUADRON_MCP_TOKEN=<at least 32 characters> node packages/mcp/src/local/cli.ts --http --port 8787
```

Without the variable a token is generated and printed once on stderr. The listener serves
`POST /mcp` at `127.0.0.1`, one stateless request at a time, and checks on every request:

- the `Authorization: Bearer` token, compared in constant time (401 otherwise);
- the `Host` header and, when present, the `Origin` header against the listener's own address
  (403 otherwise), so a web page cannot reach it through a rebinding name.

Add `--origin https://mcp.example.org` for a listener behind your own proxy, and `--host` to bind a
different address. Keep the token in your secret store; never commit it.

## What it serves

`list_squadrons`, `get_treasury`, `get_positions`, `get_exposure`, `list_proposals`,
`analyze_proposal`, `get_policies`, `check_compliance` and `simulate_hedge` answer from the stored
squadron. `analyze_proposal` answers for the proposals that have a stored analysis, and
`simulate_hedge` for the hedge the stored data simulates; any other request returns a plain
failure. The four draft and submit tools are listed, as in the hosted endpoint, but refuse because
the session holds no write scope.

Values are exact decimal strings and every result is checked against the frozen contract before it
is sent.

## Live data

To serve a squadron read from its RPC endpoint instead of the stored data, compose
`createLocalHost` and `startLocalHttp` from `@opensquadron/mcp/server` with handlers backed by the
server's read path, as `apps/server` does for the hosted endpoint.
