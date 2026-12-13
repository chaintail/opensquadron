/**
 * Settings, wallet identity, verified requests, optional member services, local reads and the shell.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { forgetSharedReads } from "@opensquadron/solana";
import { SettingsProvider, useSettings } from "./SettingsProvider.tsx";
import { IdentityProvider, useIdentity } from "./identity.tsx";
import { SigningBoundary } from "./SigningBoundary.tsx";
import { MemberSessionProvider } from "../features/connect/MemberSessionProvider.tsx";
import { RouterProvider } from "./router.tsx";
import { routes } from "./discover.ts";
import { Shell } from "./Shell.tsx";
import { PriceSource } from "../data/market/PriceSource.tsx";
import { watchVaults } from "../data/live/vaults.ts";
import { vaultQuery } from "./vaultRefresh.ts";
import { DataProviderRoot } from "../data/api/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import { createDeferredProvider } from "./deferredProvider.ts";
import { rereadDelay, retryRead, retryReadDelay } from "./readError.ts";
import { AgentRunReaderProvider } from "../panels/why/data.ts";
import type { AgentRunReader } from "../panels/why/data.ts";

function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      // A rate-limited read is retried after the server's wait instead of after 1 s and 2 s.
      // A read whose retries are spent is read again by itself, at most REREADS times, only while the tab is visible.
      queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: retryRead, retryDelay: retryReadDelay, refetchOnWindowFocus: true, refetchInterval: rereadDelay },
    },
  });
  // A retry or "Try again" after a failed read reads the chain again instead of reusing a kept answer.
  client.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "failed") forgetSharedReads();
  });
  return client;
}

/** Cached reads belong to the endpoints they came from: a change of endpoints drops them. */
function DataCache({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function AppData({ dataProvider, children }: { dataProvider?: DataProvider; children: ReactNode }) {
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const watching = identity.mode === "watch" ? identity.key : null;
  const member = identity.mode === "wallet" ? identity.key : null;
  const memberRef = useRef(member);
  memberRef.current = member;
  const key = JSON.stringify([settings.network, settings.rpcPrimary, settings.rpcSecondary, settings.serverUrl, watching]);
  const provider = useMemo(() => dataProvider ?? createDeferredProvider(settings, watching, () => memberRef.current),
    [dataProvider, settings.network, settings.rpcPrimary, settings.rpcSecondary, settings.serverUrl, watching]);
  // Remount atomically: neither cached data nor a late response survives a connection change.
  const data = <DataProviderRoot provider={provider}>{children}</DataProviderRoot>;
  const mainnet = settings.network === "mainnet-beta";
  return (
    <DataCache key={key}>
      <MemberLists member={member} />
      <VaultRefresh />
      {dataProvider ? data : (
        <PriceSource server={mainnet ? settings.serverUrl : ""} rpcPair={mainnet && pair.ok ? pair.pair : undefined} session={member}>
          {data}
        </PriceSource>
      )}
    </DataCache>
  );
}

/** A vault can be tracked or hidden from Assets here or in another browser tab. */
function VaultRefresh() {
  const { settings } = useSettings();
  const client = useQueryClient();
  useEffect(() => watchVaults(settings.network, multisig => {
    void client.resetQueries({ predicate: q => vaultQuery(q.queryKey, multisig) });
  }), [client, settings.network]);
  return null;
}

/**
 * A wallet that connects, changes or disconnects changes which squadrons are found by member key:
 * only the squadron lists are read again, so no screen remounts and no form is lost.
 */
function MemberLists({ member }: { member: string | null }) {
  const client = useQueryClient();
  const seen = useRef(member);
  useEffect(() => {
    if (seen.current === member) return;
    seen.current = member;
    void client.resetQueries({ predicate: (q) => q.queryKey[0] === "opensquadron" && q.queryKey[3] === "useSquadrons" });
  }, [client, member]);
  return null;
}

/**
 * Release reads follow settings and watch identity; a development provider can be supplied, and with
 * it a reader of agent runs for the "Why" panel (data/api has no agent-run hook yet).
 */
export function App({ dataProvider, agentRuns }: { dataProvider?: DataProvider; agentRuns?: AgentRunReader }) {
  const routed = (
      <RouterProvider routes={routes}>
        <Shell />
      </RouterProvider>
  );
  const shell = agentRuns ? <AgentRunReaderProvider reader={agentRuns}>{routed}</AgentRunReaderProvider> : routed;
  return (
    <SettingsProvider>
      <IdentityProvider>
        {/* Keep the Wallet Standard adapter outside development effect replay. Its unmount
            destroys the account listener and a second effect reuses that disconnected instance. */}
        <StrictMode>
          <SigningBoundary>
            <MemberSessionProvider>
              <AppData dataProvider={dataProvider}>{shell}</AppData>
            </MemberSessionProvider>
          </SigningBoundary>
        </StrictMode>
      </IdentityProvider>
    </SettingsProvider>
  );
}
