import { Buffer } from "buffer/index.js";
import "./shell.css";
// The one place the app loads the design tokens; the kit stylesheet is mounted by Shell.
import "@opensquadron/ui-tokens/tokens.css";

// Install the same browser implementation used by the SDKs before evaluating their modules.
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };

await import("./mount.tsx");
