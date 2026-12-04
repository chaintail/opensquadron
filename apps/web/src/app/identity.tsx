/**
 * Who the app is acting for.
 *
 * - `wallet`: a connected wallet; screens may offer actions that need a signature.
 * - `watch`: an address entered by hand; everything reads as that key, nothing can be signed.
 * - `none`: no identity; read-only pages such as a squadron link still work.
 *
 * Connecting a wallet ends watching, and watching disconnects the wallet: one identity at a time.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { WalletError } from "@solana/wallet-adapter-base";
import { isAddress } from "./address.ts";
import { WalletProviders } from "./wallet.tsx";

export type Identity =
  | { mode: "none" }
  | { mode: "wallet"; key: string; walletName: string; walletIcon: string }
  | { mode: "watch"; key: string };

export interface WalletProblem {
  walletName: string | undefined;
  kind: "connect" | "other";
  at: number;
}

export interface IdentityApi {
  identity: Identity;
  /** True only with a connected wallet. */
  canSign: boolean;
  /** Starts watching an address. Returns false when the text is not a Solana address. */
  watch(address: string): boolean;
  stopWatching(): void;
  /** The last wallet error, cleared by `clearProblem` or a successful connection. */
  problem: WalletProblem | null;
  clearProblem(): void;
}

export const WATCH_STORAGE_KEY = "opensquadron.watch.v1";

function readWatch(): string | null {
  try {
    const v = window.localStorage.getItem(WATCH_STORAGE_KEY);
    return v !== null && isAddress(v) ? v : null;
  } catch {
    return null;
  }
}

function writeWatch(address: string | null): void {
  try {
    if (address === null) window.localStorage.removeItem(WATCH_STORAGE_KEY);
    else window.localStorage.setItem(WATCH_STORAGE_KEY, address);
  } catch {
    // Storage unavailable (private mode); watching lasts for this page only.
  }
}

const IdentityContext = createContext<IdentityApi | null>(null);

function IdentityState({ children, problem, setProblem }: { children: ReactNode; problem: WalletProblem | null; setProblem: (p: WalletProblem | null) => void }) {
  const { publicKey, wallet, connected, disconnect } = useWallet();
  const [watching, setWatching] = useState<string | null>(readWatch);

  // A wallet that connects ends watching. Only the moment of connecting counts, so watching an
  // address while a wallet is still disconnecting is not undone.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current) {
      setProblem(null);
      writeWatch(null);
      setWatching(null);
    }
    wasConnected.current = connected;
  }, [connected, setProblem]);

  const watch = useCallback(
    (address: string) => {
      const a = address.trim();
      if (!isAddress(a)) return false;
      writeWatch(a);
      setWatching(a);
      if (connected) void disconnect().catch(() => undefined);
      return true;
    },
    [connected, disconnect],
  );

  const stopWatching = useCallback(() => {
    writeWatch(null);
    setWatching(null);
  }, []);

  const identity = useMemo<Identity>(() => {
    if (connected && publicKey && wallet) {
      return { mode: "wallet", key: publicKey.toBase58(), walletName: wallet.adapter.name, walletIcon: wallet.adapter.icon };
    }
    if (watching !== null) return { mode: "watch", key: watching };
    return { mode: "none" };
  }, [connected, publicKey, wallet, watching]);

  const clearProblem = useCallback(() => setProblem(null), [setProblem]);

  const value = useMemo<IdentityApi>(
    () => ({ identity, canSign: identity.mode === "wallet", watch, stopWatching, problem, clearProblem }),
    [identity, watch, stopWatching, problem, clearProblem],
  );
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>;
}

export function IdentityProvider({ children }: { children: ReactNode }) {
  const [problem, setProblem] = useState<WalletProblem | null>(null);
  const onError = useCallback((error: WalletError, walletName?: string) => {
    const kind = /Connection|NotReady|WindowClosed|WindowBlocked/.test(error.name) ? "connect" : "other";
    setProblem({ walletName, kind, at: Date.now() });
  }, []);
  return (
    <WalletProviders onError={onError}>
      <IdentityState problem={problem} setProblem={setProblem}>
        {children}
      </IdentityState>
    </WalletProviders>
  );
}

export function useIdentity(): IdentityApi {
  const api = useContext(IdentityContext);
  if (!api) throw new Error("useIdentity needs the app shell");
  return api;
}
