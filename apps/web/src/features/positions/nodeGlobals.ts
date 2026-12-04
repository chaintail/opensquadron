/**
 * The Solana libraries the close builders use (`@sqds/multisig` through Node's `util` shim, anchor,
 * spl-token) read a global `Buffer` and `process.env`, which browsers do not have. The close sources
 * import this module first, so the screen itself loads without them and nothing changes for code
 * that already finds both. Bridged here until the shell provides them (README.md, change requests).
 */
// "buffer/" names the npm package (the app dependency), not Node's built-in module.
import { Buffer } from "buffer/index.js";

const g = globalThis as { Buffer?: unknown; process?: { env?: Record<string, string | undefined> } };
if (g.Buffer === undefined) g.Buffer = Buffer;
if (g.process === undefined) g.process = { env: {} };
else if (g.process.env === undefined) g.process.env = {};
