/**
 * @opensquadron/mcp / local: start-up options for the local token mode.
 *
 * Local mode serves the same 13 tools as the hosted endpoint without the OAuth server, over stdio
 * (the client starts the process) or over HTTP with one bearer token. Parsing lives here and holds no
 * secret; token checks and listeners live behind `@opensquadron/mcp/server`.
 */

/** The environment variable that carries the bearer token for the HTTP form. */
export const LOCAL_TOKEN_ENV = "OPENSQUADRON_MCP_TOKEN";
export const LOCAL_DEFAULT_HOST = "127.0.0.1";
export const LOCAL_DEFAULT_PORT = 8787;
/** A token shorter than this is refused: it is the only thing between a listener and the squadron data. */
export const LOCAL_TOKEN_MIN_LENGTH = 32;

export type LocalMode = "list" | "stdio" | "http";

export interface LocalOptions {
  mode: LocalMode;
  host: string;
  port: number;
  /** Extra origin allowed to call the HTTP form, for a self-hoster behind a proxy. */
  origin?: string;
  /** The member key the local principal speaks for; defaults to the first voting member. */
  member?: string;
}

export const LOCAL_USAGE = [
  "Usage: node packages/mcp/src/local/cli.ts <mode> [options]",
  "",
  "Modes",
  "  --list            print the tool list and exit",
  "  --stdio           serve one MCP client on stdin and stdout",
  `  --http            serve MCP over HTTP at /mcp; the bearer token comes from ${LOCAL_TOKEN_ENV}`,
  "                    or is generated and printed once on stderr",
  "",
  "Options",
  `  --host <host>     HTTP bind address (default ${LOCAL_DEFAULT_HOST})`,
  `  --port <port>     HTTP port (default ${LOCAL_DEFAULT_PORT}; 0 picks a free port)`,
  "  --origin <url>    one more origin allowed to call the HTTP form",
  "  --member <key>    the member key the session speaks for",
].join("\n");

export class LocalUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalUsageError";
  }
}

const MODES: Record<string, LocalMode> = { "--list": "list", "--stdio": "stdio", "--http": "http" };

/** Parses the command line. Throws LocalUsageError with a message fit to print. */
export function parseLocalArgs(argv: readonly string[]): LocalOptions {
  let mode: LocalMode | undefined;
  let host = LOCAL_DEFAULT_HOST;
  let port = LOCAL_DEFAULT_PORT;
  let origin: string | undefined;
  let member: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg in MODES) {
      if (mode !== undefined) throw new LocalUsageError("Choose one of --list, --stdio or --http.");
      mode = MODES[arg];
      continue;
    }
    if (!["--host", "--port", "--origin", "--member"].includes(arg)) throw new LocalUsageError(`Unknown option ${arg}.`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new LocalUsageError(`${arg} needs a value.`);
    if (arg === "--host") host = value;
    else if (arg === "--origin") {
      let parsed: URL;
      try { parsed = new URL(value); } catch { throw new LocalUsageError("--origin needs an absolute http or https origin."); }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== value) {
        throw new LocalUsageError("--origin needs an absolute http or https origin with no path.");
      }
      origin = value;
    } else if (arg === "--member") member = value;
    else {
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new LocalUsageError("--port needs a number from 0 to 65535.");
      port = Number(value);
    }
  }
  if (mode === undefined) throw new LocalUsageError("Choose one of --list, --stdio or --http.");
  return { mode, host, port, ...(origin ? { origin } : {}), ...(member ? { member } : {}) };
}
