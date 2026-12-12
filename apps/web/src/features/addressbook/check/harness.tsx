/**
 * Mounts the shell and the address book on the fixture provider, for the screen checks and
 * captures. Development server only; never part of a build. Tests set the saved list in local
 * storage before the page loads.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { MULTISIG } from "../../send/check/constants.ts";
import { RouterProvider, navigate } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";

registerMobileWallet();
const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, retry: false, refetchOnWindowFocus: false } } });
const fromSquadron = new URLSearchParams(window.location.search).has("squadron");
window.history.replaceState(null, "", fromSquadron ? `/s/${MULTISIG}/assets` : "/addressbook");
function VisitBook() {
  useEffect(() => { if (fromSquadron) navigate("/addressbook"); }, []);
  return <Shell />;
}
createRoot(document.getElementById("root") as HTMLElement).render(
  <SettingsProvider>
    <QueryClientProvider client={client}>
      <DataProviderRoot provider={createFixtureProvider(createFixtureData())}>
        <IdentityProvider>
          <RouterProvider routes={routes}>
            <VisitBook />
          </RouterProvider>
        </IdentityProvider>
      </DataProviderRoot>
    </QueryClientProvider>
  </SettingsProvider>,
);
