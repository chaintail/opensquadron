/**
 * Loads the signing stack on first use, after the browser runtime it needs. Development builds
 * get the local chain and its data source; release builds get the live engine on the two
 * endpoints from settings. The local modules are not part of a release bundle.
 */
import type { Address } from "@opensquadron/contracts";
import type { DataProvider } from "../../data/api/index.ts";
import type { SignEngine } from "./engine.ts";

export interface SignStack {
  engine: SignEngine;
  /** A data source for this screen's hooks; absent when the app's own source applies. */
  provider?: DataProvider;
  /** A squadron the local chain holds at another address. */
  relocate?: { from: Address; to: Address };
}

export async function loadSignStack(pair: readonly [string, string] | null): Promise<SignStack> {
  await import("./runtime.ts");
  if (import.meta.env.DEV) {
    const { createLocalStack } = await import("./fixture/stack.ts");
    return createLocalStack();
  }
  if (!pair) throw new Error("Add a second endpoint in Settings to sign.");
  const { createLiveEngine } = await import("./live.ts");
  return { engine: createLiveEngine(pair) };
}
