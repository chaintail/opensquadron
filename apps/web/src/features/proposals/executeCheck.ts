/**
 * The execute check behind S10's Execute button. The read path never simulates an execute, so the
 * dock asks the signing engine on this device: a fresh two-endpoint read of the proposal, then the
 * real execute built for the connected executor, which the builder simulates and refuses when it
 * fails. Only a build that passes confirms the check. Nothing is signed or sent here. The hook that
 * runs it for the dock is `useExecuteCheck` in hooks.ts; `watchExecuteCheck` runs it again on
 * `recheckIn`'s schedule.
 */
import type { Address, SimulationCheck, U64 } from "@opensquadron/contracts";
import { isEndpointBehindError } from "../../data/live/index.ts";
import type { SignEngine } from "../sign/engine.ts";
import { PrepareError } from "../sign/engine.ts";

const ENDPOINTS_DISAGREE = "The two RPC endpoints disagree.";
export const ENDPOINT_BEHIND = "An RPC endpoint is behind.";

/** True when an execute check is still waiting for a lagging RPC endpoint to catch up. */
export function isExecuteCheckBehind(check: SimulationCheck | undefined): boolean {
  return check?.verdict === "unconfirmed" && check.error === ENDPOINT_BEHIND;
}

/** Runs the execute check for one proposal and executor and says what it found. */
export async function checkExecute(engine: SignEngine, multisig: Address, index: U64, executor: Address): Promise<SimulationCheck> {
  const base = { scope: "execute" as const, diffs: [] };
  let read;
  try {
    read = await engine.read(multisig, index);
  } catch (e) {
    if (isEndpointBehindError(e)) return { ...base, verdict: "unconfirmed", error: ENDPOINT_BEHIND };
    throw e;
  }
  if (read.kind === "mismatch") return { ...base, verdict: "unconfirmed", error: ENDPOINTS_DISAGREE };
  try {
    await engine.prepare("execute", read, executor);
    return { ...base, verdict: "confirmed" };
  } catch (e) {
    if (isEndpointBehindError(e)) return { ...base, verdict: "unconfirmed", error: ENDPOINT_BEHIND };
    if (!(e instanceof PrepareError)) return { ...base, verdict: "unconfirmed", error: e instanceof Error ? e.message : String(e) };
    const f = e.failure;
    if (f.kind === "executeCheck") return { ...base, verdict: "contradicted", error: f.message };
    if (f.kind === "locked") return { ...base, verdict: "unconfirmed", reason: "locked" };
    if (f.kind === "mismatch") return { ...base, verdict: "unconfirmed", error: ENDPOINTS_DISAGREE };
    return { ...base, verdict: "unconfirmed", error: f.message };
  }
}

/** A lagging endpoint behind minContextSlot: re-check soon while it catches up. */
export const BEHIND_RECHECK_MS = 3_000;
/** A chain Clock still short of the release: read again soon, the confirmed Clock trails the local one. */
export const LOCKED_RECHECK_MS = 5_000;
/** An endpoint disagreement or a failed read: read again later. */
export const FAILED_RECHECK_MS = 15_000;
/** Fast rechecks after the first check, per proposal, executor and endpoint pair. */
export const MAX_RECHECKS = 12;
/**
 * After the fast rechecks, an unconfirmed check runs once a minute for as long as the proposal is
 * open: an endpoint outage or a lock that outlasts the fast phase still ends in a check, and a broken
 * endpoint sees one check a minute from each open proposal, a quarter of the fast failure rate.
 */
export const SLOW_RECHECK_MS = 60_000;

/**
 * When to run the execute check again after `check`, the result of recheck number `done` (0 for the
 * first check); null when it stands. Only an unconfirmed check is retried: a confirmed one opens
 * Execute and a contradicted one is the simulation's answer. Execute stays closed until a later
 * check is confirmed.
 */
export function recheckIn(check: SimulationCheck, done: number): number | null {
  if (check.verdict !== "unconfirmed") return null;
  if (done >= MAX_RECHECKS) return SLOW_RECHECK_MS;
  if (isExecuteCheckBehind(check)) return BEHIND_RECHECK_MS;
  return check.reason === "locked" ? LOCKED_RECHECK_MS : FAILED_RECHECK_MS;
}

/** The page the check runs in: whether it is hidden, and a wake when it is visible or online again. */
export interface CheckPage {
  hidden(): boolean;
  /** Calls `wake` when the page becomes visible or the browser is back online; returns the unsubscribe. */
  listen(wake: () => void): () => void;
}

/**
 * Runs the execute check now and again on `recheckIn`'s schedule until it stands, and at once when
 * the page wakes. One check is in flight at a time; nothing runs while the page is hidden. `show`
 * gets every answer; a failed `run` is an unconfirmed check. Returns the stop: it clears the timer
 * and the listeners, and no answer is shown after it.
 */
export function watchExecuteCheck(run: () => Promise<SimulationCheck>, show: (check: SimulationCheck) => void, page: CheckPage): () => void {
  let alive = true;
  let open = true;
  let busy = false;
  let woken = false;
  let done = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const settle = (check: SimulationCheck) => {
    busy = false;
    if (!alive) return;
    show(check);
    const wait = recheckIn(check, done);
    done += 1;
    if (wait === null) {
      open = false;
      return;
    }
    if (woken) {
      woken = false;
      next();
    } else {
      timer = setTimeout(() => {
        timer = undefined;
        next();
      }, wait);
    }
  };
  const next = () => {
    if (!alive || !open) return;
    if (busy) {
      woken = true;
      return;
    }
    // Hidden: the wake on visible runs it.
    if (page.hidden()) return;
    clear();
    busy = true;
    Promise.resolve()
      .then(run)
      .catch((e: unknown): SimulationCheck => ({
        scope: "execute",
        verdict: "unconfirmed",
        error: isEndpointBehindError(e) ? ENDPOINT_BEHIND : (e instanceof Error ? e.message : String(e)),
        diffs: [],
      }))
      .then(settle);
  };
  const unlisten = page.listen(next);
  next();
  return () => {
    alive = false;
    clear();
    unlisten();
  };
}
