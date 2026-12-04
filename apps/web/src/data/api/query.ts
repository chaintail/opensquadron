import { queryOptions } from "@tanstack/react-query";
import type { DataHookName, DataHookParams } from "@opensquadron/contracts";
import type { DataProvider } from "./provider.ts";

const scopes = new WeakMap<DataProvider, number>();
let nextScope = 0;

function scope(provider: DataProvider): number {
  let value = scopes.get(provider);
  if (value === undefined) {
    value = ++nextScope;
    scopes.set(provider, value);
  }
  return value;
}

/** Provider instances own their cache: changing source can never reuse another source's result. */
export function dataQueryOptions<N extends DataHookName>(provider: DataProvider, name: N, params: DataHookParams<N>) {
  // Detach keys and requests from caller mutation. Object key order is canonicalised by Query.
  const request = structuredClone(params);
  return queryOptions({
    queryKey: ["opensquadron", "data", scope(provider), name, request] as const,
    queryFn: ({ signal }) => provider.read(name, request, { signal }),
  });
}
