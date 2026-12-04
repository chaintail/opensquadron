/**
 * What the reclaim sheet runs on. Development builds get the local chain and its data source; release
 * builds get the live port on the two endpoints from settings. The local modules load only through
 * `import.meta.env.DEV`, so they are not part of a release bundle.
 */
import type { Address } from "@opensquadron/contracts";
import type { DataProvider } from "../../data/api/index.ts";
import type { ReclaimPort } from "./reclaim.ts";

export interface ReclaimStack {
  port: ReclaimPort;
  /** A data source for this screen's hooks; absent when the app's own source applies. */
  provider?: DataProvider;
  /** A squadron the local chain holds at another address. */
  relocate?: { from: Address; to: Address };
}

export async function loadReclaimStack(pair: readonly [string, string] | null): Promise<ReclaimStack> {
  await import("./runtime.ts");
  if (import.meta.env.DEV) {
    const { createLocalStack } = await import("./fixture/local.ts");
    return createLocalStack();
  }
  if (!pair) throw new Error("Add a second endpoint in Settings to reclaim.");
  const { createLivePort } = await import("./reclaim.ts");
  return { port: createLivePort(pair) };
}
