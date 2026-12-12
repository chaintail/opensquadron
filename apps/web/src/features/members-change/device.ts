/**
 * The device's chain connection for this screen.
 *
 * Release builds read through the two independent endpoints of Settings (the signing path of
 * AGENTS.md): without a valid pair there is nothing to sign with, and the screen says so.
 * Development builds read a small in-memory chain seeded from the squadron the fixture hooks serve
 * (dev/chain.ts); that module loads behind `import.meta.env.DEV` and is not in a release bundle.
 */
import "./runtime.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { useSettings } from "../../app/index.ts";
import { createBroadcastPair } from "../../data/live/broadcast.ts";
import { EndpointMismatchError, readState } from "./engine.ts";
import type { Device, DeviceRpc, Known } from "./engine.ts";

export type DeviceState = { status: "pending" } | { status: "needsPair" } | { status: "ready"; device: Device };

export function useDevice(args: { multisig: Address; snapshot: SquadronSnapshot | undefined; key: Address | null }): DeviceState {
  const { pair } = useSettings();
  const live = useMemo<DeviceState>(() => {
    if (!pair.ok) return { status: "needsPair" };
    const [a, b] = pair.pair;
    return {
      status: "ready",
      device: {
        rpc: new SolanaRpc([a, b]) as unknown as DeviceRpc,
        readers: [new SolanaRpc([a]), new SolanaRpc([b])],
        broadcast: createBroadcastPair([a, b]),
        multisig: args.multisig,
      },
    };
  }, [pair, args.multisig]);

  const [dev, setDev] = useState<{ snapshot: SquadronSnapshot; key: Address; device: Device } | null>(null);
  const { snapshot, key } = args;
  useEffect(() => {
    if (!import.meta.env.DEV || !snapshot || !key) return;
    let current = true;
    void import("./dev/chain.ts").then((m) => {
      if (current) setDev({ snapshot, key, device: m.createDevChain({ snapshot, key }) });
    });
    return () => {
      current = false;
    };
  }, [snapshot, key]);

  if (!import.meta.env.DEV) return live;
  return dev && dev.key === key && dev.snapshot === snapshot && snapshot?.multisig === args.multisig
    ? { status: "ready", device: dev.device } : { status: "pending" };
}

export type ReadState =
  | { status: "pending" }
  | { status: "ready"; snapshot: SquadronSnapshot }
  | { status: "mismatch" }
  | { status: "error"; message: string; error: unknown };

/** The squadron and its spending limits as the device reads them from both endpoints. */
export function useDeviceRead(device: Device | null, known: Known): { state: ReadState; again: () => void } {
  const [result, setResult] = useState<{ device: Device; request: string; state: ReadState } | null>(null);
  const [round, setRound] = useState(0);
  const request = JSON.stringify([round, known.agentKeys, known.vaultIndexes]);
  useEffect(() => {
    if (!device) return;
    let current = true;
    const commit = (state: ReadState) => {
      if (current) setResult({ device, request, state });
    };
    readState(device, known).then(
      (snapshot) => commit({ status: "ready", snapshot }),
      (error: unknown) => commit(error instanceof EndpointMismatchError ? { status: "mismatch" } : { status: "error", message: error instanceof Error ? error.message : String(error), error }),
    );
    return () => { current = false; };
    // The request key includes both arrays by value, so callers may pass a fresh Known object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device, request]);
  const again = useCallback(() => setRound((n) => n + 1), []);
  const ready = result && result.device === device && result.request === request;
  return { state: ready ? result.state : { status: "pending" }, again };
}
