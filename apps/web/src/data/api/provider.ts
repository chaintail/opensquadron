import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";

export interface DataReadContext {
  signal: AbortSignal;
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
