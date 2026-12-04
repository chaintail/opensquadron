import { Buffer } from "buffer/index.js";
import "./shell.css";

// Install the same browser implementation used by the SDKs before evaluating their modules.
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
const browserGlobals = globalThis as unknown as { process?: { env: Record<string, string> } };
browserGlobals.process ??= { env: {} };

await import("./mount.tsx");
