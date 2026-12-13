/**
 * The device's chain connection for this screen.
 *
 * Release builds read through two independent endpoints from Settings (the signing path of
 * AGENTS.md): without a valid pair there is nothing to sign with, and the screen says so. Development
 * builds read a small in-memory chain seeded from the same local data the hooks serve (see
 * dev/bank.ts); that module sits behind `import.meta.env.DEV` and is not in a release bundle.
 */
import "./runtime.ts";
import { useEffect, useMemo, useState } from "react";
import type { Address, SquadronSnapshot, ValuedBalance } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { useSettings } from "../../app/index.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import type { DeviceRpc } from "./engine.ts";

export type ChainState =
  | { status: "pending" }
  | { status: "needsPair" }
  | { status: "ready"; rpc: DeviceRpc; broadcast?: BroadcastPairClients; /** The multisig the device reads and signs against. */ multisig: Address };

export function useChain(args: { multisig: Address; snapshot: SquadronSnapshot | undefined; balances: readonly ValuedBalance[] | undefined; key: Address | null; vaultIndex?: number }): ChainState {
  const { pair } = useSettings();
  const device = useMemo<ChainState>(() => {
    if (!pair.ok) return { status: "needsPair" };
    return {
      status: "ready",
      rpc: new SolanaRpc([...pair.pair]) as unknown as DeviceRpc,
      broadcast: createBroadcastPair(pair.pair),
      multisig: args.multisig,
    };
  }, [pair, args.multisig]);

  const [dev, setDev] = useState<ChainState>({ status: "pending" });
  const { snapshot, balances, key, vaultIndex = 0 } = args;
  useEffect(() => {
    if (!import.meta.env.DEV || !snapshot || !balances || !key) return;
    let live = true;
    void import("./dev/chain.ts").then((m) => {
      if (live) setDev(m.createDevChain({ snapshot, balances, key, vaultIndex }));
    });
    return () => {
      live = false;
    };
  }, [snapshot, balances, key, vaultIndex]);

  return import.meta.env.DEV ? dev : device;
}
