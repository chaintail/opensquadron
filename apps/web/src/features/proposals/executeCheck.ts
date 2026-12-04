/**
 * The execute check behind S10's Execute button. The read path never simulates an execute, so the
 * dock asks the signing engine on this device: a fresh two-endpoint read of the proposal, then the
 * real execute built for the connected executor, which the builder simulates and refuses when it
 * fails. Only a build that passes confirms the check. Nothing is signed or sent here. The hook that
 * runs it for the dock is `useExecuteCheck` in hooks.ts; `recheckIn` says when it runs again.
 */
import type { Address, SimulationCheck, U64 } from "@opensquadron/contracts";
import type { SignEngine } from "../sign/engine.ts";
import { PrepareError } from "../sign/engine.ts";

const ENDPOINTS_DISAGREE = "The two RPC endpoints disagree.";

/** Runs the execute check for one proposal and executor and says what it found. */
export async function checkExecute(engine: SignEngine, multisig: Address, index: U64, executor: Address): Promise<SimulationCheck> {
  const base = { scope: "execute" as const, diffs: [] };
  const read = await engine.read(multisig, index);
  if (read.kind === "mismatch") return { ...base, verdict: "unconfirmed", error: ENDPOINTS_DISAGREE };
  try {
    await engine.prepare("execute", read, executor);
    return { ...base, verdict: "confirmed" };
  } catch (e) {
    if (!(e instanceof PrepareError)) return { ...base, verdict: "unconfirmed", error: e instanceof Error ? e.message : String(e) };
    const f = e.failure;
    if (f.kind === "executeCheck") return { ...base, verdict: "contradicted", error: f.message };
    if (f.kind === "locked") return { ...base, verdict: "unconfirmed", reason: "locked" };
    if (f.kind === "mismatch") return { ...base, verdict: "unconfirmed", error: ENDPOINTS_DISAGREE };
    return { ...base, verdict: "unconfirmed", error: f.message };
  }
}

/** A chain Clock still short of the release: read again soon, the confirmed Clock trails the local one. */
export const LOCKED_RECHECK_MS = 5_000;
/** An endpoint disagreement or a failed read: read again later. */
export const FAILED_RECHECK_MS = 15_000;
/** Rechecks after the first check, per proposal, executor and endpoint pair. */
export const MAX_RECHECKS = 12;

/**
 * When to run the execute check again after `check`, the result of recheck number `done` (0 for the
 * first check); null when it stands. Only an unconfirmed check is retried: a confirmed one opens
 * Execute and a contradicted one is the simulation's answer. Execute stays closed until a later
 * check is confirmed.
 */
export function recheckIn(check: SimulationCheck, done: number): number | null {
  if (check.verdict !== "unconfirmed" || done >= MAX_RECHECKS) return null;
  return check.reason === "locked" ? LOCKED_RECHECK_MS : FAILED_RECHECK_MS;
}
