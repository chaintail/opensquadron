/**
 * The paired apps as a query. The data hooks of the app have no read for them yet (a change
 * request), so this is the one query of the screen: it keeps the last good list when a refresh
 * fails, which the screen reports as stale, and it does not retry behind the person's back.
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import type { PairedClient } from "@opensquadron/contracts";
import { mcpClient } from "./client.ts";
import type { McpClient } from "./client.ts";

export const PAIRED_KEY = ["opensquadron", "mcp", "paired-clients"] as const;

export function useMcpClient(serverUrl: string): McpClient {
  return useMemo(() => mcpClient(serverUrl), [serverUrl]);
}

export function usePairedClients(client: McpClient, enabled: boolean): UseQueryResult<PairedClient[], Error> {
  return useQuery({ queryKey: PAIRED_KEY, queryFn: () => client.list(), enabled, retry: false, staleTime: 0 });
}
