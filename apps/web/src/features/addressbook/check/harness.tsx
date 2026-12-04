/**
 * Mounts the shell and the address book on the fixture provider, for the screen checks and
 * captures. Development server only; never part of a build. Tests set the saved list in local
 * storage before the page loads.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";

registerMobileWallet();
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, retry: false, refetchOnWindowFocus: false } } });
window.history.replaceState(null, "", "/addressbook");
createRoot(document.getElementById("root") as HTMLElement).render(
  <SettingsProvider>
    <QueryClientProvider client={client}>
      <DataProviderRoot provider={createFixtureProvider(createFixtureData())}>
        <IdentityProvider>
          <RouterProvider routes={routes}>
            <Shell />
          </RouterProvider>
        </IdentityProvider>
      </DataProviderRoot>
    </QueryClientProvider>
  </SettingsProvider>,
);
