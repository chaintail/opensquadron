// Squads and its account decoders use the Buffer API in their browser paths.
import { Buffer } from "buffer/index.js";

globalThis.Buffer ??= Buffer as typeof globalThis.Buffer;
// Beet's browser dependency graph reads process.env while initializing its codecs.
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
