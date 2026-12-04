import { createContext, createElement, useContext } from "react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import type { DataProvider } from "./provider.ts";
import { dataQueryOptions } from "./query.ts";

const ProviderContext = createContext<DataProvider | null>(null);

/** Mount inside the shell's QueryClientProvider; select the source explicitly at startup. */
export function DataProviderRoot({ provider, children }: { provider: DataProvider; children: ReactNode }) {
  return createElement(ProviderContext.Provider, { value: provider }, children);
}

export interface DataHookOptions {
  /** Wait for a wallet, selected squadron or dependent read without conditional hook calls. */
  enabled?: boolean;
}

function useData<N extends DataHookName>(name: N, params: DataHookParams<N>, options: DataHookOptions = {}): UseQueryResult<DataHookResult<N>, Error> {
  const provider = useContext(ProviderContext);
  if (!provider) throw new Error("Data hooks require DataProviderRoot inside QueryClientProvider");
  return useQuery({ ...dataQueryOptions(provider, name, params), enabled: options.enabled });
}

export const useSquadrons = (params: DataHookParams<"useSquadrons"> = {}, options?: DataHookOptions) => useData("useSquadrons", params, options);
export const useSquadron = (params: DataHookParams<"useSquadron">, options?: DataHookOptions) => useData("useSquadron", params, options);
export const useOverview = (params: DataHookParams<"useOverview">, options?: DataHookOptions) => useData("useOverview", params, options);
export const useBalances = (params: DataHookParams<"useBalances">, options?: DataHookOptions) => useData("useBalances", params, options);
export const useProposals = (params: DataHookParams<"useProposals">, options?: DataHookOptions) => useData("useProposals", params, options);
export const useProposal = (params: DataHookParams<"useProposal">, options?: DataHookOptions) => useData("useProposal", params, options);
export const useSettlement = (params: DataHookParams<"useSettlement">, options?: DataHookOptions) => useData("useSettlement", params, options);
export const usePositions = (params: DataHookParams<"usePositions">, options?: DataHookOptions) => useData("usePositions", params, options);
export const useRisk = (params: DataHookParams<"useRisk">, options?: DataHookOptions) => useData("useRisk", params, options);
export const useHealth = (params: DataHookParams<"useHealth">, options?: DataHookOptions) => useData("useHealth", params, options);
export const useIntel = (params: DataHookParams<"useIntel">, options?: DataHookOptions) => useData("useIntel", params, options);
export const useVenueMarkets = (params: DataHookParams<"useVenueMarkets"> = {}, options?: DataHookOptions) => useData("useVenueMarkets", params, options);
export const useVenueStatus = (params: DataHookParams<"useVenueStatus">, options?: DataHookOptions) => useData("useVenueStatus", params, options);
export const usePrices = (params: DataHookParams<"usePrices">, options?: DataHookOptions) => useData("usePrices", params, options);
export const usePriceHistory = (params: DataHookParams<"usePriceHistory">, options?: DataHookOptions) => useData("usePriceHistory", params, options);
export const usePools = (params: DataHookParams<"usePools">, options?: DataHookOptions) => useData("usePools", params, options);
export const useGlobalMarket = (params: DataHookParams<"useGlobalMarket"> = {}, options?: DataHookOptions) => useData("useGlobalMarket", params, options);
export const useCallLog = (params: DataHookParams<"useCallLog"> = {}, options?: DataHookOptions) => useData("useCallLog", params, options);
