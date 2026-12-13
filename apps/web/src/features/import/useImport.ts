import { useCallback, useEffect, useState } from "react";
import type { SimulationCheck } from "@opensquadron/contracts";
import { isEndpointMismatch } from "../send/engine.ts";
import type { DeviceRpc } from "../send/engine.ts";
import { ImportStop, planImport, prepareImport, resolveSource, simulateImport, wireSize } from "./plan.ts";
import type { Analysis, ImportInput, PendingLookup, PlannedImport } from "./plan.ts";

type Source = Analysis | PendingLookup;
const blocked = (value: Source) => !("requiresLookup" in value) && !!value.restriction;

export type Checked =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; check: SimulationCheck; planned: PlannedImport; proposalBytes: number | null; priorityFee: string; proposalRent: string | null; compressed: boolean }
  | { state: "stopped"; reason: "endpoints" | "reads"; message: string }
  | { state: "unavailable" };

interface Result {
  rpc: DeviceRpc;
  analysis: Source;
  input: ImportInput;
  round: number;
  checked: Checked;
}

/** The caller memoizes inputs, so a new source or connection hides the last result during render. */
export function useImportChecks(rpc: DeviceRpc | null, input: ImportInput | null, analysis: Source | null): { checked: Checked; again: () => void } {
  const [result, setResult] = useState<Result | null>(null);
  const [round, setRound] = useState(0);
  const again = useCallback(() => setRound((r) => r + 1), []);
  useEffect(() => {
    if (!rpc || !input || !analysis || blocked(analysis)) return;
    let live = true;
    const finish = (checked: Checked) => {
      if (live) setResult({ rpc, input, analysis, round, checked });
    };
    const run = async () => {
      try {
        const resolved = "requiresLookup" in analysis ? await resolveSource(rpc, input, analysis) : analysis;
        if (!live) return;
        const planned = await planImport(rpc, input, resolved);
        if (!live) return;
        const check = await simulateImport(rpc, planned, input.creator);
        if (!live) return;
        const made = await prepareImport(rpc, input, planned, false);
        if (made.ok) finish({ state: "done", check, planned, proposalBytes: wireSize(made.value), priorityFee: made.value.checked.computeBudget.priorityFeeLamports, proposalRent: made.value.proposalRent,
          compressed: made.value.intent.payloadHash === planned.analysis.lookupPayloadHash });
        else if ("stop" in made && made.stop.code === "tooLarge") finish({ state: "done", check, planned, proposalBytes: null, priorityFee: "0", proposalRent: null, compressed: false });
        else throw "stop" in made ? made.stop : new ImportStop("changed", made.refusal.message);
      } catch (error) {
        if (isEndpointMismatch(error)) finish({ state: "stopped", reason: "endpoints", message: "" });
        else if (error instanceof ImportStop) finish({ state: "stopped", reason: "reads", message: error.message });
        else finish({ state: "unavailable" });
      }
    };
    const timer = setTimeout(() => void run(), 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [rpc, input, analysis, round]);
  if (!rpc || !input || !analysis || blocked(analysis)) return { checked: { state: "idle" }, again };
  if (result?.rpc !== rpc || result.input !== input || result.analysis !== analysis || result.round !== round)
    return { checked: { state: "running" }, again };
  return { checked: result.checked, again };
}
