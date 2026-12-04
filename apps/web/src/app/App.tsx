/**
 * Providers, outermost first: settings (endpoints) > data cache > wallets and identity > router > shell.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SettingsProvider, useSettings } from "./SettingsProvider.tsx";
import { IdentityProvider } from "./identity.tsx";
import { RouterProvider } from "./router.tsx";
import { routes } from "./discover.ts";
import { Shell } from "./Shell.tsx";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: 2, refetchOnWindowFocus: true },
    },
  });
}

/** Cached reads belong to the endpoints they came from: a change of endpoints drops them. */
function DataCache({ children }: { children: ReactNode }) {
  const { readEndpoint, settings } = useSettings();
  const [client] = useState(createQueryClient);
  const key = `${settings.network}|${readEndpoint}|${settings.serverUrl}`;
  const [seen, setSeen] = useState(key);
  useEffect(() => {
    if (key !== seen) {
      client.clear();
      setSeen(key);
    }
  }, [key, seen, client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function App() {
  return (
    <SettingsProvider>
      <DataCache>
        <IdentityProvider>
          <RouterProvider routes={routes}>
            <Shell />
          </RouterProvider>
        </IdentityProvider>
      </DataCache>
    </SettingsProvider>
  );
}
