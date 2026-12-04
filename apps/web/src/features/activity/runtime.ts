// Squads and its account codecs use the Buffer API in their browser paths, and beet reads
// process.env while it initialises. The reclaim stack loads only after this module has run.
import { Buffer } from "buffer/index.js";

globalThis.Buffer ??= Buffer as unknown as typeof globalThis.Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
