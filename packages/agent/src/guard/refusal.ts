/**
 * How a guard refusal reads in an agent run. Pure; safe for every client.
 */
import type { TxRefusal } from "@opensquadron/contracts";
import type { AgentRunStatus } from "@opensquadron/contracts/agentic";
import { isTxRefusedError } from "@opensquadron/txcheck";

/** The guard's refusal carried by `error`, or null when `error` is something else. */
export function guardRefusal(error: unknown): TxRefusal | null {
  return isTxRefusedError(error) ? error.refusal : null;
}

/** The `AgentRunRecord.status` for a run whose signing step threw `error`. */
export function runStatusForSigningError(error: unknown): Extract<AgentRunStatus, "refused-by-guard" | "error"> {
  return guardRefusal(error) ? "refused-by-guard" : "error";
}
