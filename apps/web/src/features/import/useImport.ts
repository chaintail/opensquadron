/**
 * What the device works out about a pasted transaction after the pure decode: the two-endpoint
 * reads, the simulation as the vault, and whether the proposal fits one transaction. It runs when
 * the paste is a supported transaction and this key may propose, after a short pause so pasting
 * in pieces does not queue one run per piece, and again on request. A result belongs to the exact
 * input it was made for; any change to the input drops it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { SimulationCheck } from "@opensquadron/contracts";
import type { DeviceRpc } from "../send/engine.ts";
import { EndpointMismatchError, ImportStop, PACKET_DATA_SIZE, planImport, prepareImport, simulateImport, wireSize } from "./plan.ts";
import type { Analysis, ImportInput, PlannedImport } from "./plan.ts";

export type Checked =
  | { state: "idle" }
  | { state: "running" }
  | {
      state: "done";
      check: SimulationCheck;
      planned: PlannedImport;
      /** The proposal transaction's size on the wire; null when it needs more than one transaction. */
      proposalBytes: number | null;
    }
  /** The reads contradict the screen, or the two endpoints disagree. Not acknowledgeable. */
  | { state: "stopped"; reason: "endpoints" | "reads"; message: string }
  /** No result could be made; "Simulate again" tries once more. */
  | { state: "unavailable" };

const PAUSE_MS = 350;

export function useImportChecks(rpc: DeviceRpc | null, input: ImportInput | null, analysis: Analysis | null): { checked: Checked; again: () => void } {
  const [checked, setChecked] = useState<Checked>({ state: "idle" });
  const [round, setRound] = useState(0);
  const serial = useRef(0);
  const key = input === null || analysis === null ? null : `${JSON.stringify(input)}:${analysis.payloadHash}`;

  useEffect(() => {
    const mine = ++serial.current;
    if (rpc === null || input === null || analysis === null) {
      setChecked({ state: "idle" });
      return undefined;
    }
    setChecked({ state: "running" });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const planned = await planImport(rpc, input, analysis);
          const check = await simulateImport(rpc, planned, input.creator);
          const made = await prepareImport(rpc, input, planned, false);
          let proposalBytes: number | null = null;
          if (made.ok) proposalBytes = wireSize(made.value);
          else if ("stop" in made && made.stop.code === "tooLarge") proposalBytes = null;
          else if ("refusal" in made) throw new ImportStop("changed", made.refusal.message);
          if (serial.current === mine) setChecked({ state: "done", check, planned, proposalBytes });
        } catch (error) {
          if (serial.current !== mine) return;
          if (error instanceof EndpointMismatchError) setChecked({ state: "stopped", reason: "endpoints", message: error.message });
          else if (error instanceof ImportStop && error.code !== "missing") setChecked({ state: "stopped", reason: "reads", message: error.message });
          else setChecked({ state: "unavailable" });
        }
      })();
    }, round === 0 ? PAUSE_MS : 0);
    return () => clearTimeout(timer);
    // `input` and `analysis` are compared through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc, key, round]);

  const again = useCallback(() => setRound((r) => r + 1), []);
  return { checked, again };
}

export { PACKET_DATA_SIZE };
