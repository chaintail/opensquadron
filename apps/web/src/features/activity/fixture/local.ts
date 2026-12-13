/**
 * The local world of development builds for S15: the sign sheet's local chain (real Squads account
 * bytes for the offline squadron, never a network) behind a close-aware wrapper, and the data
 * source that follows it. `globalThis.__opensquadronActivity` steers the data for browser checks:
 *   delayMs   every read waits this long (the loading state)
 *   down      every read fails (the error state)
 *   empty     no proposal has executed (the empty state)
 *   noPrices  no price history (rows without dollars)
 *   noCollector the squadron has no rent collector
 * Loaded only through `import.meta.env.DEV`; a release bundle never contains it.
 */
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { localWorld } from "../../sign/fixture/world.ts";
import { createReclaimPort } from "../reclaim.ts";
import type { PayloadDecoder } from "../reclaim.ts";
import type { ReclaimStack } from "../stack.ts";
import { ClosingRpc } from "./closing.ts";

interface Steering {
  delayMs?: number;
  down?: boolean;
  empty?: boolean;
  payments?: boolean;
  noPrices?: boolean;
  noCollector?: boolean;
  receipts?: { lookupOnly: boolean; hasWire: boolean }[];
}

function steering(): Steering {
  return (globalThis as { __opensquadronActivity?: Steering }).__opensquadronActivity ?? {};
}

function steered(base: DataProvider): DataProvider {
  return {
    async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      const s = steering();
      if (s.delayMs) await new Promise((resolve) => setTimeout(resolve, s.delayMs));
      if (s.down) throw new Error("Neither endpoint answered.");
      const result = await base.read(name, params, context);
      if (name === "useProposals" && s.payments) {
        const proposals = result as DataHookResult<"useProposals">;
        const send = proposals.find(p => p.index === "2")!;
        const transfer = send.actions.find(a => a.kind === "transfer")!;
        const first = { ...transfer, to: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", amount: "0.000000001" };
        const last = { ...transfer, to: "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58", amount: "2" };
        return [
          ...proposals.filter(p => p.index !== "2"),
          { ...send, status: "executed", actions: [first, last] },
          { ...send, index: "14", status: "executed", actions: [last, { ...last, amount: "17" }] },
          { ...send, index: "15", status: "executed", actions: [first, { ...last, asset: {
            mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "FORGED", decimals: 6,
          } }] },
        ] as DataHookResult<N>;
      }
      if (name === "useProposals" && s.empty) return (result as DataHookResult<"useProposals">).filter((p) => p.status !== "executed") as DataHookResult<N>;
      if (name === "usePriceHistory" && s.noPrices) throw new Error("Price history unavailable");
      if (name === "useSquadron" && s.noCollector) return { ...(result as DataHookResult<"useSquadron">), rentCollector: null } as DataHookResult<N>;
      return result;
    },
  };
}

export function createLocalStack(): ReclaimStack {
  const world = localWorld();
  const rpc = new ClosingRpc(world.chain, world.multisig);
  const decode: PayloadDecoder = (tx) => world.chain.recorded(tx).actions;
  const port = createReclaimPort({ rpc, decode });
  return {
    port: {
      ...port,
      broadcast(wire, height, options) {
        steering().receipts?.push({ lookupOnly: options?.resumeOnly === true, hasWire: wire.length > 0 });
        return port.broadcast(wire, height, options);
      },
    },
    provider: steered(world.provider),
    relocate: { from: world.recorded, to: world.multisig },
  };
}
