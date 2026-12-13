import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { DecodedAction } from "@opensquadron/contracts";
import { ProposalCardSchema, ProposalListResultSchema, TOOL_NAMES } from "@opensquadron/contracts/agentic";
import { LOCAL_TOKEN_ENV, LocalUsageError, parseLocalArgs } from "./index.ts";
import { checkBearer, createLocalHost, startLocalHttp } from "./host.ts";
import { runLocal } from "./run.ts";
import { createStoredHandlers, defaultMember, loadStoredSquadron } from "./source.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const data = await loadStoredSquadron();
const multisig = data.snapshot.multisig;
const token = "t".repeat(40);
const other = data.snapshot.members[0]!.key;
const host = () => createLocalHost({
  handlers: createStoredHandlers(data), member: defaultMember(data),
  members: async m => m === multisig ? data.snapshot.members.map(x => x.key) : [],
});

test("parses the three modes and refuses unknown, doubled and malformed options", () => {
  assert.deepEqual(parseLocalArgs(["--list"]), { mode: "list", host: "127.0.0.1", port: 8787 });
  assert.equal(parseLocalArgs(["--http", "--port", "0", "--host", "::1"]).port, 0);
  assert.equal(parseLocalArgs(["--http", "--origin", "https://squad.example"]).origin, "https://squad.example");
  for (const argv of [[], ["--stdio", "--http"], ["--list", "--nope"], ["--http", "--port"], ["--http", "--port", "70000"],
    ["--http", "--origin", "https://squad.example/path"], ["--http", "--port", "--host"], ["constructor"],
    ["--http", "--port", "0", "--port", "8787"], ["--stdio", "--port", "0"], ["--list", "--host", "localhost"],
    ["--http", "--origin", "https://name@squad.example"], ["--list", "--member", ""]]) {
    assert.throws(() => parseLocalArgs(argv), LocalUsageError, argv.join(" "));
  }
});

test("the bearer check accepts only the exact token", () => {
  assert.equal(checkBearer(`Bearer ${token}`, token), true);
  for (const header of [undefined, "", token, `bearer ${token}`, `Bearer ${token}x`, `Bearer ${token.slice(1)}`, "Bearer  "]) {
    assert.equal(checkBearer(header, token), false, String(header));
  }
});

test("--list prints all 13 tools and the stored squadron", async () => {
  const lines: string[] = [];
  const code = await runLocal(["--list"], {}, { out: t => lines.push(t), err: t => lines.push(`ERR ${t}`) });
  assert.equal(code, 0);
  const text = lines.join("\n");
  assert.match(text, /13 tools/);
  for (const name of TOOL_NAMES) assert.match(text, new RegExp(`^  ${name} `, "m"));
  assert.match(text, new RegExp(multisig));
  assert.doesNotMatch(text, /ERR/);
});

test("a usage mistake exits 2 and prints the usage", async () => {
  const lines: string[] = [];
  assert.equal(await runLocal(["--wat"], {}, { out: t => lines.push(t), err: t => lines.push(t) }), 2);
  assert.match(lines.join("\n"), /Unknown option --wat/);
  assert.match(lines.join("\n"), /Usage:/);
  const mistaken = "x".repeat(40);
  assert.equal(await runLocal(["--http", mistaken], {}, { out: t => lines.push(t), err: t => lines.push(t) }), 2);
  assert.equal(lines.join("\n").includes(mistaken), false);
});

test("stdio: a client starts the process, lists 13 tools and reads the treasury", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "--stdio"], stderr: "ignore" });
  const client = new Client({ name: "local-stdio-test", version: "1" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    const treasury = await client.callTool({ name: "get_treasury", arguments: { multisig } });
    assert.notEqual(treasury.isError, true);
    assert.deepEqual(treasury.structuredContent, data.treasury);
    const draft = await client.callTool({ name: "draft_transfer", arguments: { multisig, mint: "SOL", to: other, amount: "1" } });
    assert.equal(draft.isError, true, "local mode holds the read scope only");
  } finally { await client.close(); }
});

test("http: bearer token, origin and host are checked on every POST and the tools answer", async () => {
  const running = await startLocalHttp({ host: host(), token, bindHost: "127.0.0.1", port: 0 });
  const post = (body: unknown, headers: Record<string, string> = {}) => fetch(running.url, {
    method: "POST", body: JSON.stringify(body), headers: {
      "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`, "MCP-Protocol-Version": "2025-11-25", ...headers,
    },
  });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  try {
    const none = await fetch(running.url, { method: "POST", body: JSON.stringify(list), headers: { "Content-Type": "application/json" } });
    assert.equal(none.status, 401);
    assert.equal(none.headers.get("www-authenticate"), 'Bearer realm="opensquadron-local"');
    assert.equal((await post(list, { Authorization: "Bearer wrong" })).status, 401);
    assert.equal((await post(list, { Origin: "https://attacker.example" })).status, 403);
    assert.equal((await fetch(running.url, { method: "GET", headers: { Authorization: `Bearer ${token}` } })).status, 405);
    assert.equal((await fetch(new URL("/other", running.url), { method: "POST" })).status, 404);
    assert.equal((await post(list, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await post(list, { "Content-Type": "application/json-extra" })).status, 415);
    assert.equal((await post({ ...list, extra: "x".repeat(65_536) })).status, 413);
    assert.equal((await fetch(running.url + "?unused=1", { method: "POST" })).status, 404);
    assert.equal((await post([list, list])).status, 400);
    const ok = await post(list);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("mcp-session-id"), null);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const tools = ((await ok.json()) as { result: { tools: { name: string }[] } }).result.tools;
    assert.deepEqual(tools.map(t => t.name), TOOL_NAMES);
    const call = (name: string, args: unknown) => post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })
      .then(r => r.json() as Promise<{ result: { isError?: boolean; structuredContent: unknown } }>);
    assert.deepEqual((await call("get_treasury", { multisig })).result.structuredContent, data.treasury);
    assert.equal((await call("get_treasury", { multisig: other })).result.isError, true);
    const proposals = (await call("list_proposals", { multisig, status: "active" })).result.structuredContent as { proposals: { index: string }[] };
    assert.deepEqual(proposals.proposals.map(p => p.index).toSorted(), ["6", "7"]);
    assert.equal((await call("submit_proposal", { multisig, draftId: "d".repeat(16), confirmCode: "c".repeat(32) })).result.isError, true);
  } finally { await running.close(); }
});

test("http refuses a short token and a wrong Host header", async () => {
  await assert.rejects(startLocalHttp({ host: host(), token: "short", bindHost: "127.0.0.1", port: 0 }), /at least 32/);
  const running = await startLocalHttp({ host: host(), token, bindHost: "127.0.0.1", port: 0 });
  try {
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(running.url, { method: "POST", headers: { Host: "rebind.example", Authorization: `Bearer ${token}`, "Content-Type": "application/json" } },
        res => { res.resume(); resolve(res.statusCode!); });
      req.on("error", reject); req.end("{}");
    });
    assert.equal(status, 403);
  } finally { await running.close(); }
});

test("the http run uses the token from the environment and stops on abort", async () => {
  const lines: string[] = [];
  const count = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const before = count();
  const stop = new AbortController();
  const run = runLocal(["--http", "--port", "0"], { [LOCAL_TOKEN_ENV]: token }, { out: t => lines.push(t), err: t => lines.push(t) }, stop.signal);
  for (let i = 0; i < 100 && !lines.some(l => l.startsWith("Serving")); i++) await new Promise(r => setTimeout(r, 20));
  const url = lines.find(l => l.startsWith("Serving"))!.slice("Serving ".length);
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(response.status, 200);
  stop.abort();
  assert.equal(await run, 0);
  assert.deepEqual(count(), before);
  assert.doesNotMatch(lines.join("\n"), new RegExp(token), "a supplied token is never echoed");
});

test("a bad proxy origin fails before binding and a listener closes once", async () => {
  const options = { host: host(), token, bindHost: "127.0.0.1", port: 0 };
  await assert.rejects(startLocalHttp({ ...options, origin: "https://proxy.example/path" }), /Invalid proxy origin/);
  await assert.rejects(startLocalHttp({ ...options, bindHost: "invalid address" }), /IP address/);
  const running = await startLocalHttp({ ...options, origin: "https://proxy.example" });
  try {
    const response = await fetch(running.url, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`, Origin: "https://proxy.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  } finally { await Promise.all([running.close(), running.close()]); }
  assert.equal(running.server.listening, false);
});

test("the stored squadron data answers each read tool with contract-valid output", async () => {
  const handlers = createStoredHandlers(data);
  const context = { principal: host().principal, signal: new AbortController().signal };
  for (const name of ["get_positions", "get_exposure", "get_policies", "check_compliance"] as const) {
    await handlers[name]({ multisig }, context);
  }
  await assert.rejects(handlers.get_treasury({ multisig: other }, context), /Unknown squadron/);
  await assert.rejects(handlers.simulate_hedge({ multisig, symbol: "SOL", targetHedgePct: "99" }, context), /no stored simulation/);
  const hedge = await handlers.simulate_hedge({ multisig, symbol: "SOL", targetHedgePct: "36.40" }, context);
  assert.equal(hedge.structuredContent.hedge?.after.inBand, true);
});

test("a saved settings proposal never borrows a later agent role, deadline or before/after comparison", async () => {
  const saved = structuredClone(data);
  const row = saved.proposals.find(p => p.kind === "config")!;
  row.creator = saved.snapshot.members.find(m => m.kind === "agent")!.key;
  const card = saved.proposalCards[0]!;
  card.index = row.index;
  card.proposalKind = "config";
  card.creator = row.creator;
  card.status = row.status;
  card.actions = row.actions;
  card.flags = row.flags;
  card.approvals = { approved: row.approved.length, rejected: row.rejected.length, threshold: row.threshold };
  card.byAgent = true;
  card.runId = "run-from-a-later-roster";
  card.executableAt = card.observedAt + 60000;
  card.findings = [{ check: "agent.configProposal", title: "Agent key", verdict: "stop", inputs: {}, sources: [] }];
  const handlers = createStoredHandlers(saved);
  const context = { principal: host().principal, signal: new AbortController().signal };
  const list = async () => (await handlers.list_proposals({ multisig }, context)).structuredContent.proposals.find(p => p.index === row.index)!;
  const read = async () => ProposalCardSchema.parse((await handlers.analyze_proposal({ multisig, index: row.index }, context)).structuredContent);
  const legacy = await read();
  assert.deepEqual(legacy.actions, []);
  assert.ok(legacy.findings.some(f => f.check === "proposal.incomplete"));
  assert.equal(legacy.runId, undefined);
  assert.equal(card.byAgent, true);
  assert.equal(card.actions.length, 1);
  row.actions = card.actions = [{ kind: "config", op: "removeSpendingLimit", before: "", after: other }];
  for (const status of ["executed", "cancelled", "rejected", "approved", "active"] as const) {
    card.status = row.status = status;
    row.stale = status !== "cancelled";
    const obsolete = status === "approved" || status === "active";
    const listed = await list();
    assert.equal(listed.creator, row.creator);
    assert.equal(listed.byAgent, false);
    assert.equal(listed.title.startsWith("No longer executable · "), obsolete);
    const result = await read();
    assert.equal(result.creator, row.creator);
    assert.equal(result.byAgent, false);
    assert.equal(result.runId, undefined);
    assert.equal(result.executableAt, undefined);
    assert.deepEqual(result.approvals, card.approvals);
    assert.deepEqual(result.actions, row.actions);
    assert.ok(result.findings.some(f => f.check === "agent.configProposal" && f.inputs.creatorKind === "unknown"));
    assert.equal(result.findings.some(f => f.inputs.obsoleteConfig === "true"), obsolete);
  }
  row.stale = false;
  row.actions = card.actions = [{ kind: "config", op: "changeThreshold", before: "2", after: "1" }];
  card.verdict = "stop";
  assert.equal((await list()).byAgent, true);
  assert.equal((await read()).verdict, "stop");
  assert.equal((await read()).byAgent, true);
  row.read.match = false;
  await assert.rejects(read(), /Inconsistent recorded settings/);
});

test("stdio and loopback agree on every stored transfer, mixed action and repeated token account", async t => {
  const saved = structuredClone(data);
  const original = saved.proposalCards[0]!;
  const row = saved.proposals.find(p => p.index === original.index)!;
  const from = "4zz7B3AhfCsejj53f77Muq3BHQ9dUcGW7fyfWTB6iiXg";
  const a = "C4PRXFV6Gf5mytVZb6RoeLsG8CjcFWzR2EJ3dvwPTUJH";
  const b = "6Dwuwdbjz2TcKMqnHiNMRD7DRekyPkBAsXDwaNSvu85F";
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const first = { kind: "transfer" as const, amount: "100.00", asset: { mint, decimals: 6, symbol: "Bogus" }, from, to: a };
  const second = { ...first, amount: "0.000001", to: b };
  const sol = { ...first, asset: { mint: "SOL", decimals: 9 }, amount: "0.000000001", to: b };
  const setup = { kind: "token.account.create" as const, detail: "Account setup, not evidence of ownership" };
  const memo = { kind: "memo" as const, detail: "Only one destination" };
  const cases: DecodedAction[][] = [
    [setup, first, memo, second], [first, { ...second, to: a }], [first, sol], [sol],
    [sol, { kind: "unknown", accounts: [], programId: a, dataHex: "ff" }],
  ];
  saved.proposals = cases.map((actions, i) => ({ ...row, index: String(i + 1), stale: i === 4, actions }));
  saved.proposalCards = saved.proposals.map(({ index, actions }) => ({ ...original, index, actions }));

  const localHost = createLocalHost({
    handlers: createStoredHandlers(saved), member: defaultMember(saved),
    members: async m => m === multisig ? saved.snapshot.members.map(s => s.key) : [],
  });
  const http = await startLocalHttp({ host: localHost, token, bindHost: "127.0.0.1", port: 0 });
  t.after(() => http.close());
  // The public CLI loads immutable examples. Feed the same synthetic dataset
  // to a child using the real stdio transport, with no fixture switch in the CLI.
  const program = `
    import { createLocalHost, serveLocalStdio } from "${new URL("./host.ts", import.meta.url).href}";
    import { createStoredHandlers, defaultMember } from "${new URL("./source.ts", import.meta.url).href}";
    const data = JSON.parse(process.argv[1]);
    await serveLocalStdio(createLocalHost({
      member: defaultMember(data), handlers: createStoredHandlers(data),
      members: async m => m === data.snapshot.multisig ? data.snapshot.members.map(s => s.key) : [],
    }));
  `;
  const transports = [
    new StdioClientTransport({ command: process.execPath, args: ["--input-type=module", "-e", program, JSON.stringify(saved)], stderr: "ignore" }),
    new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: { Authorization: "Bearer " + token } } }),
  ];
  for (const transport of transports) {
    const client = new Client({ name: "proposal-read-test", version: "1" });
    try {
      await client.connect(transport);
      const list = await client.callTool({ name: "list_proposals", arguments: { multisig } });
      assert.match(JSON.stringify(list.content), /Offline example/);
      const { proposals } = ProposalListResultSchema.parse(list.structuredContent);
      const title = (index: string) => proposals.find(p => p.index === index)!.title;
      assert.match(title("1"), /^2 transfers to 2 token accounts · 100\.000001 USDC total/);
      assert.match(title("2"), /2 transfers to 1 token account.*more than once/);
      assert.match(title("3"), /100\.00 USDC, 0\.000000001 SOL/);
      assert.doesNotMatch(title("3"), /total/);
      assert.match(title("4"), /^Send 0\.000000001 SOL to /);
      assert.match(title("5"), /^Stale · 1 transfer to 1 address and 1 other action/);
      assert.doesNotMatch(JSON.stringify(proposals), /Bogus|Only one destination|evidence of ownership/);
      for (const { index, actions } of saved.proposals) {
        const result = await client.callTool({ name: "analyze_proposal", arguments: { multisig, index } });
        const card = ProposalCardSchema.parse(result.structuredContent);
        const text = result.content as { text: string }[];
        assert.match(text[0]!.text, /Offline example/);
        assert.equal(text[1]!.text, title(index).replace(/^Stale · /, ""));
        assert.doesNotMatch(JSON.stringify(result), /Bogus/);
        assert.deepEqual(card.actions.map(a => a.kind), actions.map(a => a.kind));
        const amounts = (all: DecodedAction[]) => all.flatMap(a => a.kind === "transfer" ? [[a.amount, a.asset.mint, a.from, a.to]] : []);
        assert.deepEqual(amounts(card.actions), amounts(actions));
      }
    } finally {
      await client.close();
    }
  }
  assert.equal(first.asset.symbol, "Bogus");
});
