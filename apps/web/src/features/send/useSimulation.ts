/**
 * The preview's simulation as the vault. It runs when the form is complete, after a short pause so
 * typing does not queue one per key, and again on request. A result belongs to the exact input it
 * was made for; any change to the input drops it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { SimulationCheck } from "@opensquadron/contracts";
import { isEndpointMismatch, planTransfer, SendStop, simulatePlanned } from "./engine.ts";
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

const IDLE: Simulation = { state: "idle" };

export function useSimulation(rpc: DeviceRpc | null, input: TransferInput | null, revision: string): { simulation: Simulation; again: () => void } {
  const key = input === null ? null : JSON.stringify([input, revision]);
  // Each result carries the input it was made for. The render that follows a change of input sees
  // "idle" at once, before the effect below runs, so nothing can pair new input with an old plan.
  const [tagged, setTagged] = useState<{ key: string | null; rpc: DeviceRpc | null; simulation: Simulation }>({ key, rpc, simulation: IDLE });
  const [round, setRound] = useState(0);
  const serial = useRef(0);
  const setSimulation = useCallback((s: Simulation) => setTagged({ key, rpc, simulation: s }), [key, rpc]);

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
          if (isEndpointMismatch(error)) setSimulation({ state: "stopped", reason: "endpoints", message: (error as Error).message });
          else if (error instanceof SendStop && error.code !== "missing") setSimulation({ state: "stopped", reason: "reads", message: error.message });
          else setSimulation({ state: "unavailable" });
        }
      })();
    }, round === 0 ? PAUSE_MS : 0);
    return () => { serial.current += 1; clearTimeout(timer); };
    // `input` is compared through its serialised form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, key, round]);

  const again = useCallback(() => setRound((r) => r + 1), []);
  return { simulation: tagged.key === key && tagged.rpc === rpc ? tagged.simulation : IDLE, again };
}
