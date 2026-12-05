/**
 * The device's chain connection for this screen.
 *
 * Release builds read through two independent endpoints from Settings (the signing path of
 * AGENTS.md): without a valid pair there is nothing to sign with, and the screen says so. Development
 * builds read a small in-memory chain (dev/chain.ts) behind `import.meta.env.DEV`; it is not in a
 * release bundle. The app entry sets up Buffer and process once; this file adds no second setup.
 */
import { useEffect, useMemo, useState } from "react";
import type { Rpc } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { useSettings } from "../../app/index.ts";
import type { DeviceRpc } from "./engine.ts";

export type ChainState =
  | { status: "pending" }
  | { status: "needsPair" }
  | { status: "ready"; rpc: DeviceRpc; endpoints?: readonly [Rpc, Rpc] };

export function useChain(key: string | null): ChainState {
  const { pair } = useSettings();
  const device = useMemo<ChainState>(() => {
    if (!pair.ok) return { status: "needsPair" };
    return {
      status: "ready",
      rpc: new SolanaRpc([...pair.pair]) as unknown as DeviceRpc,
      endpoints: [
        new SolanaRpc([pair.pair[0]], { retries: 0 }),
        new SolanaRpc([pair.pair[1]], { retries: 0 }),
      ],
    };
  }, [pair]);

  const [dev, setDev] = useState<ChainState>({ status: "pending" });
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let live = true;
    void import("./dev/chain.ts").then((m) => {
      if (live) setDev(m.createDevChain(key));
    });
    return () => {
      live = false;
    };
  }, [key]);

  return import.meta.env.DEV ? dev : device;
}
