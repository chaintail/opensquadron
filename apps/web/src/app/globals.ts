/**
 * The one Buffer and process setup of the app. main.tsx imports this module before anything else,
 * so the browser Buffer is in place before Squads, web3.js or a venue SDK evaluates. Release builds
 * carry exactly one Buffer implementation (release.check.ts checks the source map).
 */
import { Buffer } from "buffer/index.js";

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
// Beet's browser dependency graph reads process.env while initializing its codecs.
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
