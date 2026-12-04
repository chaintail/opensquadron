/** Development builds: the engine over the local chain, and the data source that follows it. */
import { createSignEngine } from "../engine.ts";
import type { SignStack } from "../stack.ts";
import { localWorld } from "./world.ts";

export function createLocalStack(): SignStack {
  const world = localWorld();
  return {
    engine: createSignEngine({ rpc: world.chain, decode: world.chain.decode, readers: world.chain.readers() }),
    provider: world.provider,
    relocate: { from: world.recorded, to: world.multisig },
  };
}
