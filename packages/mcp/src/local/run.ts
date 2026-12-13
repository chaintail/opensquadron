/** The command-line entry for local mode, shared by cli.ts and the tests. */
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Address } from "@opensquadron/contracts";
import { isLocalRead } from "../tools/server.ts";
import { LOCAL_TOKEN_ENV, LOCAL_USAGE, LocalUsageError, parseLocalArgs } from "./index.ts";
import { createLocalHost, serveLocalStdio, startLocalHttp, validateLocalToken } from "./host.ts";
import { createStoredHandlers, defaultMember, loadStoredSquadron, OFFLINE_NOTICE, recordedExamples } from "./source.ts";
import { foregroundTerminal, showPrivateToken } from "./terminal.ts";

export interface LocalIo {
  out(text: string): void;
  err(text: string): void;
}
const processIo: LocalIo = { out: t => { process.stdout.write(`${t}\n`); }, err: t => { process.stderr.write(`${t}\n`); } };

/** Lists the tools exactly as a client would see them, over an in-process connection. */
export async function listLocalTools(host: ReturnType<typeof createLocalHost>, squadron: Address, io: LocalIo = processIo): Promise<number> {
  const server = host.createServer();
  const client = new Client({ name: "opensquadron-local-list", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { tools } = await client.listTools();
    const reads = tools.filter(t => isLocalRead(t.name)).length;
    io.out(`OpenSquadron MCP · ${tools.length} tools · ${reads} available for reading`);
    for (const tool of tools) io.out(`  ${tool.name.padEnd(18)} ${tool.title ?? ""}`);
    const squadrons = await client.callTool({ name: "list_squadrons", arguments: {} });
    const rows = (squadrons.structuredContent as { squadrons: { multisig: string; name?: string; navUsd?: string }[] } | undefined)?.squadrons ?? [];
    for (const row of rows) io.out(`Squadron ${row.name ?? row.multisig} (${row.multisig})${row.navUsd ? `, NAV ${row.navUsd} USD` : ""}`);
    if (!rows.some(row => row.multisig === squadron)) throw new Error("The squadron list does not include the stored squadron");
    return tools.length;
  } finally { await Promise.all([client.close(), server.close()]); }
}

/** Runs local mode and returns an exit code when the client disconnects or the listener closes. */
export async function runLocal(argv: readonly string[], env: Record<string, string | undefined>, io: LocalIo = processIo,
  signal?: AbortSignal): Promise<number> {
  if (argv.length === 1 && ["-h", "--help"].includes(argv[0]!)) { io.out(LOCAL_USAGE); return 0; }
  let options;
  try { options = parseLocalArgs(argv); } catch (error) {
    if (!(error instanceof LocalUsageError)) throw error;
    io.err(error.message); io.err(LOCAL_USAGE); return 2;
  }
  const data = await loadStoredSquadron();
  const squadron = data.snapshot.multisig;
  const member = (options.member ?? defaultMember(data)) as Address;
  if (!data.snapshot.members.some(m => m.key === member)) { io.err("That key is not a member of the stored squadron."); return 2; }
  const host = createLocalHost({
    handlers: createStoredHandlers(data), member,
    members: async multisig => multisig === squadron ? data.snapshot.members.map(m => m.key) : [],
  });
  if (options.mode === "list") {
    io.out(OFFLINE_NOTICE);
    await listLocalTools(host, squadron, io);
    const examples = recordedExamples(data);
    io.out(`${examples.proposal} ${examples.hedge}`);
    io.out("To connect an assistant, use --stdio or --http. Run --help for setup.");
    return 0;
  }
  if (options.mode === "stdio") {
    if (io === processIo && process.stdin.isTTY) io.err("Waiting for an MCP client on stdin. Press Ctrl+C to stop.");
    await serveLocalStdio(host, signal);
    return 0;
  }
  const supplied = env[LOCAL_TOKEN_ENV];
  const canGenerate = io === processIo && ["127.0.0.1", "localhost", "::1"].includes(options.host)
    && !options.origin && foregroundTerminal();
  const privateSetup = `Run in a foreground terminal on loopback, or set ${LOCAL_TOKEN_ENV} in the process environment.`;
  if (supplied === undefined && !canGenerate) { io.err(privateSetup); return 2; }
  const token = supplied ?? randomBytes(32).toString("hex");
  try { validateLocalToken(token); }
  catch {
    io.err(`${LOCAL_TOKEN_ENV} must be a random bearer token of 32 to 1024 characters without spaces.`);
    return 2;
  }
  let running;
  try {
    running = await startLocalHttp({ host, token, bindHost: options.host, port: options.port, ...(options.origin && { origin: options.origin }) });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") io.err("That port is already in use. Stop the other listener or choose --port 0 for a free port.");
    else if (code === "EACCES") io.err("Permission denied for that port. Choose an unprivileged port such as 8787.");
    else io.err("Could not start HTTP. Check the bind address and port with --help.");
    return 2;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  const stop = () => resolve();
  signal?.addEventListener("abort", stop, { once: true });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (signal?.aborted) return 0;
    io.err(OFFLINE_NOTICE);
    if (supplied === undefined && !showPrivateToken(token)) { io.err(privateSetup); return 2; }
    io.err(`Serving ${running.url}`);
    io.err("Use the bearer token in your local client. Press Ctrl+C to stop.");
    await promise;
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    signal?.removeEventListener("abort", stop);
    await running.close();
  }
}
