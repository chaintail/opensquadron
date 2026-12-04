// The decoders this screen renders through (@opensquadron/decode, Squads and the Solana token
// libraries under it) use the Buffer API and read process.env at module load in the browser.
// route.tsx imports this first; it mirrors the live data layer's runtime setup.
import { Buffer } from "buffer/index.js";

globalThis.Buffer ??= Buffer as typeof globalThis.Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };
