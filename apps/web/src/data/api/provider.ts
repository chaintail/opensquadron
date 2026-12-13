import type { ProposalHistoryProgress } from "@opensquadron/squads";
import type { BatchReview } from "./batch.ts";
import type { DataHookName, DataHookParams, DataHookResult, ValuedBalance } from "@opensquadron/contracts";

export interface DataReadContext {
  signal: AbortSignal;
  /** Counts for a strict historical read only. Never delivers partial records. */
  archiveProgress?: (step: ProposalHistoryProgress) => void;
  /** Idle collateral from this positions read only. Never add it to the tokens a vault can send. */
  idleBalances?: (balances: readonly ValuedBalance[]) => void;
  /** A small, independently checked instruction group for the exact batch being reviewed. */
  batchReview?: { first: number; report(page: BatchReview): void };
  /** All potentially actionable rows, including stale approvals. Never a partial browser window. */
  decisionsOnly?: boolean;
  /** Optional browser projection. Ordinary contract reads must remain complete or fail. */
  history?: {
    beforeIndex: string | null;
    report: (nextBeforeIndex: string | null, checkedOpen: boolean) => void;
  };
  /** Only roster UIs that can explain partial membership opt into per-squadron failures. */
  unavailableSquadron?: (multisig: string) => void;
}

/** Read projections only. Signing must freshly read and compare both RPC endpoints on device. */
export interface DataProvider {
  read<N extends DataHookName>(
    name: N,
    params: DataHookParams<N>,
    context: DataReadContext,
  ): Promise<DataHookResult<N>>;
}

export type DataReaders = {
  [N in DataHookName]: (
    params: DataHookParams<N>,
    context: DataReadContext,
  ) => DataHookResult<N> | Promise<DataHookResult<N>>;
};
