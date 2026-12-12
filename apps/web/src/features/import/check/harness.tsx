/**
 * Mounts the shell and the screen on the fixture provider with one case chosen by `?case=`, for the
 * screen checks and captures. Development server only; never part of a build.
 *
 * cases: default, loading, error
 * `window.__s14` lets a check fail every read after the first (the squadron did not refresh), or recover.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import type { WalletControl } from "../../send/check/fakeWallet.ts";
import { MULTISIG, TREASURER } from "../../send/check/constants.ts";

registerMobileWallet();
const which = new URLSearchParams(window.location.search).get("case") ?? "default";

const control = { fail: false };
const data = createFixtureData();
if (which === "vault") {
  const owner = data.snapshot.vaults.find((v) => v.index === 1)!.address;
  data.overview.balances.push({ holder: "vault", vaultIndex: 1, owner, asset: { mint: "SOL", decimals: 9 }, amount: "7000000000" });
}
if (which === "propose") {
  for (const member of data.snapshot.members) if (member.key === TREASURER) member.vote = false;
}
const payer = (window as unknown as { __sendWallet?: WalletControl }).__sendWallet?.testPayer;
if (payer) data.snapshot.members.find(m => m.key === TREASURER)!.key = payer;
const base = createFixtureProvider(data);
const provider: DataProvider = {
  async read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
    if (which === "loading") return new Promise<never>((_, reject) => context.signal.addEventListener("abort", () => reject(context.signal.reason)));
    if (which === "error" || control.fail) throw new Error("The read failed.");
    return base.read(name, params, context);
  },
};

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false } } });

declare global {
  interface Window {
    __s14: { failNow(): Promise<void>; recover(): void };
  }
}
window.__s14 = {
  async failNow() {
    control.fail = true;
    await client.refetchQueries();
  },
  recover() {
    control.fail = false;
  },
};

// The screen is reached by its own address; the page file only hosts the app.
window.history.replaceState(null, "", `/s/${MULTISIG}/import${window.location.search}`);
createRoot(document.getElementById("root") as HTMLElement).render(
  <SettingsProvider>
    <QueryClientProvider client={client}>
      <DataProviderRoot provider={provider}>
        <IdentityProvider>
          <RouterProvider routes={routes}>
            <Shell />
          </RouterProvider>
        </IdentityProvider>
      </DataProviderRoot>
    </QueryClientProvider>
  </SettingsProvider>,
);
