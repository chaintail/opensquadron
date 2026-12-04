/**
 * Local mode entry. From the repository root, after `npm ci`:
 *
 *   node packages/mcp/src/local/cli.ts --list
 *
 * See README.md in this folder for the stdio and bearer-token forms.
 */
import { runLocal } from "./run.ts";

process.exitCode = await runLocal(process.argv.slice(2), process.env);
