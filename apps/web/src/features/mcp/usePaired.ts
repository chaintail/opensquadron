import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useIdentity } from "../../app/index.ts";
import { useMemberSession } from "../connect/MemberSessionProvider.tsx";
import type { McpClient } from "./client.ts";
import { serverClient, verifyEndpoint } from "./serverClient.ts";

export function useConnections(serverUrl: string) {
  const { identity } = useIdentity();
  const session = useMemberSession();
  const origin = serverUrl.replace(/\/+$/, "");
  // Development previews must explicitly install a scenario. Ordinary local
  // development uses the same member session and remote API as a release.
  const preview = import.meta.env.DEV && window.__mcpCase !== undefined;
  const wallet = preview && identity.mode === "wallet" ? identity.key : session.wallet;
  const client = useMemo((): McpClient | null => {
    if (!origin || !wallet) return null;
    if (preview) {
      const local = import("./fixtureClient.ts").then(m => m.pageFixtureClient());
      return {
        list: async signal => { const client = await local; signal?.throwIfAborted(); return client.list(signal); },
        remove: async id => (await local).remove(id),
      };
    }
    if (!session.fetcher) return null;
    return serverClient(origin, wallet, session.fetcher);
  }, [preview, wallet, session.fetcher, origin]);
  const scope = useMemo(() => ["opensquadron", "mcp", "paired-clients", origin, wallet, session.expiresAt, preview] as const,
    [origin, wallet, session.expiresAt, preview]);
  const query = useQuery({
    queryKey: scope,
    queryFn: ({ signal }) => client!.list(signal),
    enabled: !!client,
    retry: false, staleTime: 0, gcTime: 0,
  });
  const discovery = useQuery({
    queryKey: ["opensquadron", "mcp", "setup", origin],
    queryFn: ({ signal }) => verifyEndpoint(origin, signal),
    enabled: !!origin && !preview && session.state !== "off",
    retry: false, staleTime: 60_000,
  });
  return { session, preview, wallet, scope, query, discovery, client };
}
