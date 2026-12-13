import type { ProposalHistoryProgress, ProposalRangeEvidence } from "@opensquadron/squads";
import type { BatchReview } from "./batch.ts";
import type { RosterDiscovery } from "./roster.ts";
import type { Address, DataHookName, DataHookParams, DataHookResult, ValuedBalance } from "@opensquadron/contracts";

/** A projection of the paired token-account read, never a source instruction or signing approval. */
export interface TokenAccountEvidence {
  address: Address;
  program: Address;
  associated: boolean;
  state: "initialized" | "frozen" | "unsupported";
  slot: number;
}
export type AccountBalance = ValuedBalance & { tokenAccount?: TokenAccountEvidence };

export interface DataReadContext {
  /** Source account for each token in this same balances read, in the same order. */
  tokenAccounts?: (balances: readonly AccountBalance[]) => void;
  signal: AbortSignal;
  /** Counts for a strict historical read only. Never delivers partial records. */
  archiveProgress?: (step: ProposalHistoryProgress) => void;
  /** Refresh the group for a range without updating any full-history query. */
  activityGroup?: true;
  /** One inclusive check for Activity only. Confirm after verifying gaps and decoding every retained row. */
  archiveRange?: {
    from: string;
    to: string;
    highest: string;
    report: (evidence: ProposalRangeEvidence) => void;
  };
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
  /** Optional address-search coverage. Never supplied on ordinary useSquadrons reads. */
  discovery?: RosterDiscovery;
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
