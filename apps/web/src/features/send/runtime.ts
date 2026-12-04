// The Squads and Solana libraries use the Buffer API in their browser paths, and Beet's codecs read
// process.env while they initialise. Import this module before any of them.
import { Buffer } from "buffer/index.js";

globalThis.Buffer ??= Buffer as typeof globalThis.Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
