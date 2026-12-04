/** The command-line entry for local mode, shared by cli.ts and the tests. */
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Address } from "@opensquadron/contracts";
import { LOCAL_TOKEN_ENV, LOCAL_USAGE, LocalUsageError, parseLocalArgs } from "./index.ts";
import { createLocalHost, serveLocalStdio, startLocalHttp } from "./host.ts";
import { createStoredHandlers, defaultMember, loadStoredSquadron } from "./source.ts";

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
    io.out(`OpenSquadron MCP, local mode: ${tools.length} tools`);
    for (const tool of tools) io.out(`  ${tool.name.padEnd(18)} ${tool.title ?? ""}`);
    const squadrons = await client.callTool({ name: "list_squadrons", arguments: {} });
    const rows = (squadrons.structuredContent as { squadrons: { multisig: string; name?: string; navUsd?: string }[] } | undefined)?.squadrons ?? [];
    for (const row of rows) io.out(`Squadron ${row.name ?? row.multisig} (${row.multisig})${row.navUsd ? `, NAV ${row.navUsd} USD` : ""}`);
    if (!rows.some(row => row.multisig === squadron)) throw new Error("The squadron list does not include the stored squadron");
    return tools.length;
  } finally { await Promise.all([client.close(), server.close()]); }
}

/** Runs local mode. Returns the exit code; the HTTP form returns only after the listener closes. */
export async function runLocal(argv: readonly string[], env: Record<string, string | undefined>, io: LocalIo = processIo,
  signal?: AbortSignal): Promise<number> {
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
  if (options.mode === "list") { await listLocalTools(host, squadron, io); return 0; }
  if (options.mode === "stdio") { await serveLocalStdio(host); return 0; }
  const supplied = env[LOCAL_TOKEN_ENV];
  const token = supplied ?? randomBytes(32).toString("hex");
  let running;
  try { running = await startLocalHttp({ host, token, bindHost: options.host, port: options.port, ...(options.origin ? { origin: options.origin } : {}) }); }
  catch (error) { io.err((error as Error).message); return 2; }
  io.err(`Serving ${running.url}`);
  if (supplied === undefined) io.err(`Bearer token (shown once): ${token}`);
  await new Promise<void>(resolve => {
    const stop = () => resolve();
    signal?.addEventListener("abort", stop, { once: true });
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    if (signal?.aborted) resolve();
  });
  await running.close();
  return 0;
}
