/**
 * Wallets.
 *
 * Desktop and in-app browsers: every wallet that announces itself through the wallet standard is
 * listed; nothing is hard-coded. Android browsers: the Mobile Wallet Adapter is registered as one
 * more wallet-standard wallet, so Seed Vault Wallet and any other MWA wallet on the phone connect
 * through the same list. The app never holds a key.
 */
import { useCallback, useMemo } from "react";
import type { ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import type { Adapter, WalletError } from "@solana/wallet-adapter-base";
import {
  createDefaultAuthorizationCache,
  createDefaultWalletNotFoundHandler,
  registerMwa,
} from "@solana-mobile/wallet-standard-mobile";
import type { Settings } from "./settings.ts";
import { useSettings, loadSettings } from "./SettingsProvider.tsx";

export const WALLET_STORAGE_KEY = "opensquadron.wallet.v1";

const CHAIN: Readonly<Record<Settings["network"], `solana:${string}`>> = {
  "mainnet-beta": "solana:mainnet",
  devnet: "solana:devnet",
};

let registered = false;

/** Registers the Mobile Wallet Adapter on Android browsers. Safe to call more than once. */
export function registerMobileWallet(): void {
  if (registered) return;
  registered = true;
  registerMwa({
    appIdentity: { name: "OpenSquadron", uri: window.location.origin },
    authorizationCache: createDefaultAuthorizationCache(),
    chains: [CHAIN["mainnet-beta"], CHAIN.devnet],
    // Read at connect time, so a network change in settings applies to the next connection.
    chainSelector: { select: async () => CHAIN[loadSettings().network] },
    onWalletNotFound: createDefaultWalletNotFoundHandler(),
  });
}

const EMPTY_WALLETS: never[] = [];

export function WalletProviders({ children, onError }: { children: ReactNode; onError: (error: WalletError, walletName?: string) => void }) {
  const { readEndpoint } = useSettings();
  const config = useMemo(() => ({ commitment: "confirmed" as const }), []);
  const handleError = useCallback((e: WalletError, adapter?: Adapter) => onError(e, adapter?.name), [onError]);
  return (
    <ConnectionProvider endpoint={readEndpoint} config={config}>
      <WalletProvider wallets={EMPTY_WALLETS} autoConnect localStorageKey={WALLET_STORAGE_KEY} onError={handleError}>
        {children}
      </WalletProvider>
    </ConnectionProvider>
  );
}
