/**
 * The preview's simulation as the vault. It runs when the form is complete, after a short pause so
 * typing does not queue one per key, and again on request. A result belongs to the exact input it
 * was made for; any change to the input drops it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { SimulationCheck } from "@opensquadron/contracts";
import { EndpointMismatchError, planTransfer, SendStop, simulatePlanned } from "./engine.ts";
import type { DeviceRpc, PlannedTransfer, TransferInput } from "./engine.ts";

export type Simulation =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; check: SimulationCheck; planned: PlannedTransfer }
  /** The reads contradict the screen, or the two endpoints disagree. Not acknowledgeable. */
  | { state: "stopped"; reason: "endpoints" | "reads"; message: string }
  /** No result could be made; "Simulate again" tries once more. */
  | { state: "unavailable" };

const PAUSE_MS = 350;

export function useSimulation(rpc: DeviceRpc | null, input: TransferInput | null): { simulation: Simulation; again: () => void } {
  const [simulation, setSimulation] = useState<Simulation>({ state: "idle" });
  const [round, setRound] = useState(0);
  const serial = useRef(0);
  const key = input === null ? null : JSON.stringify(input);

  useEffect(() => {
    const mine = ++serial.current;
    if (rpc === null || input === null) {
      setSimulation({ state: "idle" });
      return undefined;
    }
    setSimulation({ state: "running" });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const planned = await planTransfer(rpc, input);
          const check = await simulatePlanned(rpc, planned, input.creator);
          if (serial.current === mine) setSimulation({ state: "done", check, planned });
        } catch (error) {
          if (serial.current !== mine) return;
          if (error instanceof EndpointMismatchError) setSimulation({ state: "stopped", reason: "endpoints", message: error.message });
          else if (error instanceof SendStop && error.code !== "missing") setSimulation({ state: "stopped", reason: "reads", message: error.message });
          else setSimulation({ state: "unavailable" });
        }
      })();
    }, round === 0 ? PAUSE_MS : 0);
    return () => clearTimeout(timer);
    // `input` is compared through its serialised form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, key, round]);

  const again = useCallback(() => setRound((r) => r + 1), []);
  return { simulation, again };
}
