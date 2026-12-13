/**
 * Local mode entry. From the repository root, after `npm ci`:
 *
 *   node packages/mcp/src/local/cli.ts --list
 *
 * See README.md in this folder for the stdio and bearer-token forms.
 */
import { runLocal } from "./run.ts";

// A client or a command such as `head` may finish before the last response is written.
process.stdout.on("error", error => {
  process.exit((error as NodeJS.ErrnoException).code === "EPIPE" ? 0 : 1);
});

try {
  process.exitCode = await runLocal(process.argv.slice(2), process.env);
} catch {
  // A dependency or provider exception may contain private configuration or paths.
  process.stderr.write("OpenSquadron could not start. Check Node 24 and run npm ci in the repository root.\n");
  process.exitCode = 1;
}
