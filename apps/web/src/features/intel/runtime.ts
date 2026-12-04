// The intelligence checks read through packages that use the Buffer API and process.env at load
// in the browser. route.tsx and the panel import this first, as the other screens do.
import { Buffer } from "buffer/index.js";

globalThis.Buffer ??= Buffer as typeof globalThis.Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
