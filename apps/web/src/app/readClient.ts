import { QueryClient, type Query } from "@tanstack/react-query";
import { forgetSharedReads, ProtocolError } from "@opensquadron/solana";
import type { DataProvider } from "../data/api/provider.ts";
import { dataQueryOptions } from "../data/api/query.ts";
import { isGroupAccountFailure, LiveDataError } from "../data/live/errors.ts";
import { rateLimit, rereadDelay, retryRead, retryReadDelay } from "./readError.ts";

function retryGroupRead(failures: number, error: unknown) {
  if (!isGroupAccountFailure(error)) return retryRead(failures, error);
  if (failures > 0 || !retryRead(failures, error)) return false;
  if (rateLimit(error)) return true;
  // The verified client preserves each transport's cause. A silent leg
  // already used its operation timeout. Give a quick drop one more try.
  let cause: unknown = error;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth++, cause = cause.cause) {
    if (cause.name === "AbortError" || cause.name === "TimeoutError" ||
        cause instanceof LiveDataError || cause instanceof ProtocolError ||
        ("retryable" in cause && cause.retryable === false)) return false;
  }
  return true;
}

function afterThrottle(query: Query) {
  const error = query.state.error;
  return !isGroupAccountFailure(error) || (rateLimit(error)?.retryAt ?? 0) <= Date.now();
}

export function subscribeSharedReadReset(client: QueryClient): () => void {
  return client.getQueryCache().subscribe(event => {
    if (event.type !== "updated") return;
    // Discard a successful first leg if its peer failed. Both automatic
    // and manual retries should obtain a new pair of observations.
    if (event.action.type === "failed" || (event.action.type === "error" &&
        event.query.queryKey[3] === "useSquadron" && isGroupAccountFailure(event.action.error))) {
      forgetSharedReads();
    }
  });
}

export function createQueryClient(provider: DataProvider, options: { subscribe?: boolean } = {}): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: retryRead, retryDelay: retryReadDelay, refetchOnWindowFocus: true, refetchInterval: rereadDelay },
    },
  });
  // Match the current provider and method, dropping only the address params.
  // A shared transport error in another view must keep that view's policy.
  const prefix = dataQueryOptions(provider, "useSquadron", { multisig: "" }).queryKey.slice(0, -1);
  client.setQueryDefaults(prefix, {
    retry: retryGroupRead,
    refetchInterval: q => isGroupAccountFailure(q.state.error) ? false : rereadDelay(q),
    retryOnMount: afterThrottle,
    refetchOnMount: afterThrottle,
    refetchOnReconnect: afterThrottle,
    refetchOnWindowFocus: afterThrottle,
  });
  if (options.subscribe !== false) subscribeSharedReadReset(client);
  return client;
}
