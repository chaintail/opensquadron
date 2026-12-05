/**
 * Providers, outermost first: settings (endpoints) > data cache > wallets and identity > router > shell.
 */
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsProvider, useSettings } from "./SettingsProvider.tsx";
import { IdentityProvider, useIdentity } from "./identity.tsx";
import { RouterProvider } from "./router.tsx";
import { routes } from "./discover.ts";
import { Shell } from "./Shell.tsx";
import { DataProviderRoot } from "../data/api/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import { createStartupProvider } from "./liveProvider.ts";
import { AgentRunReaderProvider } from "../panels/why/data.ts";
import type { AgentRunReader } from "../panels/why/data.ts";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: 2, refetchOnWindowFocus: true },
    },
  });
}

/** Cached reads belong to the endpoints they came from: a change of endpoints drops them. */
function DataCache({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function AppData({ dataProvider, children }: { dataProvider?: DataProvider; children: ReactNode }) {
  const { settings } = useSettings();
  const { identity } = useIdentity();
  const watching = identity.mode === "watch" ? identity.key : null;
  const key = JSON.stringify([settings.network, settings.rpcPrimary, settings.rpcSecondary, settings.serverUrl, watching]);
  const provider = useMemo(() => dataProvider ?? createStartupProvider(settings, watching),
    [dataProvider, settings.network, settings.rpcPrimary, settings.rpcSecondary, settings.serverUrl, watching]);
  // Remount atomically: neither cached data nor a late response survives a connection change.
  return <DataCache key={key}><DataProviderRoot provider={provider}>{children}</DataProviderRoot></DataCache>;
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
      <IdentityProvider><AppData dataProvider={dataProvider}>{shell}</AppData></IdentityProvider>
    </SettingsProvider>
  );
}
