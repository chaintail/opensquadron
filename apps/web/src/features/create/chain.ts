/**
 * The device's chain connection for this screen.
 *
 * The ordinary app always uses the real Settings pair. Only the isolated test entry mounts a
 * fixture provider, gated out of the release build. A development URL cannot simulate success.
 */
import { createContext, useContext, useMemo } from "react";
import type { Rpc } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { useSettings } from "../../app/index.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import type { DeviceRpc } from "./engine.ts";

export type ChainState =
  | { status: "needsPair" }
  | { status: "ready"; rpc: DeviceRpc; endpoints: readonly [Rpc, Rpc]; broadcast?: BroadcastPairClients };

export const DevelopmentChain = createContext<((key: string | null) => ChainState) | null>(null);

export function useChain(key: string | null): ChainState {
  const { pair } = useSettings();
  const fixture = useContext(DevelopmentChain);
  return useMemo<ChainState>(() => {
    if (import.meta.env.DEV && fixture) return fixture(key);
    if (!pair.ok) return { status: "needsPair" };
    const broadcast = createBroadcastPair(pair.pair);
    return {
      status: "ready",
      rpc: new SolanaRpc([...pair.pair]) as unknown as DeviceRpc,
      endpoints: broadcast.endpoints,
      broadcast,
    };
  }, [fixture, key, pair]);
}
