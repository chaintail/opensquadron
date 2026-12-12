/**
 * Mounts the shell and the screen on the fixture provider with one case chosen by `?case=`, for the
 * screen checks and captures. Development server only; never part of a build.
 *
 * cases: default, loading, error
 * `window.__s14` lets a check fail every read after the first (the squadron did not refresh), or recover.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { Fragment, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult } from "@opensquadron/contracts";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { SigningBoundary } from "../../../app/SigningBoundary.tsx";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { navigate, RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { parsePath } from "../../../app/registry.ts";
import { Shell } from "../../../app/Shell.tsx";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { ENDPOINTS, fixture } from "../../swap/e2e/fixture.ts";
import { registerMobileWallet } from "../../../app/wallet.tsx";
import type { WalletControl } from "../../send/check/fakeWallet.ts";
import { MULTISIG, TREASURER } from "../../send/check/constants.ts";
import { AppRequestReview } from "../ImportScreen.tsx";
import type { AppRequest, AppResult } from "../request.ts";

registerMobileWallet();
const which = new URLSearchParams(window.location.search).get("case") ?? "default";

const swap = which === "app-swap";
const site = which === "app" || swap;
const Boundary = site ? SigningBoundary : Fragment;
if (site && !swap) installSigningNetwork();
const control = { fail: false };
const data = createFixtureData();
// The local bank derives its addresses from the fixture's create key. Match those
// addresses in the mock read provider so app review can enforce the real PDA check.
const payer = (window as unknown as { __sendWallet?: WalletControl }).__sendWallet?.testPayer;
const swapBank = swap ? fixture(true, payer) : null;
const multisig = swapBank?.multisig ?? (site ? multisigPda(data.snapshot.createKey) : MULTISIG);
if (swapBank) {
  globalThis.fetch = swapBank.fetch;
  window.swapFixture = swapBank.state;
  data.snapshot.threshold = 1;
  data.snapshot.timeLockSec = 60;
  data.prices.SOL!.value = "57.88";
  for (const price of Object.values(data.prices)) price.sourceAt = price.observedAt = Date.now();
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    network: "mainnet-beta", version: 1, serverUrl: "", rpcPrimary: ENDPOINTS[0], rpcSecondary: ENDPOINTS[1],
  }));
}
if (site) {
  data.snapshot.multisig = multisig;
  for (const vault of data.snapshot.vaults) vault.address = vaultPda(multisig, vault.index);
  for (const balance of data.overview.balances) {
    if (balance.holder === "vault") balance.owner = vaultPda(multisig, balance.vaultIndex);
  }
}
if (which === "vault" || site) {
  const owner = data.snapshot.vaults.find((v) => v.index === 1)!.address;
  data.overview.balances.push({ holder: "vault", vaultIndex: 1, owner, asset: { mint: "SOL", decimals: 9 }, amount: "7000000000" });
}
if (site && window.__s14Site?.mismatch) data.snapshot.vaults.find(v => v.index === 1)!.address = vaultPda(multisig, 0);
if (which === "propose") {
  for (const member of data.snapshot.members) if (member.key === TREASURER) member.vote = false;
}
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
    __s14Site?: {
      request: AppRequest; results: AppResult[]; declines: number; mismatch: boolean;
      revoked?: boolean; received?: number;
      replace?: (request: AppRequest | null) => void;
    };
  }
}
function MockSite() {
  const client = window.__s14Site!;
  const [request, setRequest] = useState<AppRequest | null>(client.request);
  useEffect(() => {
    client.replace = setRequest;
    return () => { delete client.replace; };
  }, [client]);
  if (!request) return <p data-testid="s14-cancelled">Closed</p>;
  const grant = {
    receivedAt: client.received ??= Date.now(),
    isCurrent: () => !client.revoked,
    disconnect: (path?: string) => {
      client.revoked = true;
      client.declines++;
      setRequest(null);
      if (path) navigate(path);
    },
  };
  return <AppRequestReview {...request} grant={grant} onReject={() => { client.declines++; setRequest(null); }}
    onResult={result => { client.results.push(result); setRequest(null); }} />;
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
const path = "/s/:multisig/app-review";
const segments = parsePath(path);
if (typeof segments === "string") throw new Error(segments);
const screens = site ? [...routes, { feature: "import", path, segments, title: "App review", element: <MockSite /> }] : routes;
window.history.replaceState(null, "", `/s/${multisig}/${site ? "app-review" : "import"}${window.location.search}`);
createRoot(document.getElementById("root") as HTMLElement).render(
  <SettingsProvider>
    <QueryClientProvider client={client}>
      <DataProviderRoot provider={provider}>
        <IdentityProvider>
          <Boundary>
            <RouterProvider routes={screens}>
              <Shell />
            </RouterProvider>
          </Boundary>
        </IdentityProvider>
      </DataProviderRoot>
    </QueryClientProvider>
  </SettingsProvider>,
);
