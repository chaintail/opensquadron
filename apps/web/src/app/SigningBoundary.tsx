import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet, WalletContext } from "@solana/wallet-adapter-react";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { loadSettings, useSettings } from "./SettingsProvider.tsx";
import { walletBatchHandoff, walletHandoff } from "./transactionGuard.ts";
import { requestVerifiedSignature, sameConnection, SigningNetworkError } from "./cluster.ts";

/** One boundary for all web transaction features, including old callbacks in an open sheet. */
export function SigningBoundary({ children }: { children: ReactNode }) {
  const wallet = useWallet();
  const { settings, readEndpoint } = useSettings();
  const adapter = wallet.wallet?.adapter;
  const key = wallet.publicKey?.toBase58();
  const connected = wallet.connected && !wallet.disconnecting && !wallet.connecting;
  const [problem, setProblem] = useState<string>();
  const inProgress = useRef(false);
  const session = useMemo(() => ({
    adapter, key, connected, network: settings.network, serverUrl: settings.serverUrl,
    primary: settings.rpcPrimary, secondary: settings.rpcSecondary,
  }), [adapter, key, connected, settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary]);
  const active = useRef<typeof session | null>(null);
  useLayoutEffect(() => {
    active.current = session;
    setProblem(undefined);
    return () => { active.current = null; };
  }, [session]);
  const run = useCallback(async <T,>(sign: () => Promise<T>): Promise<T> => {
    if (inProgress.current) throw new SigningNetworkError("busy", settings.network);
    inProgress.current = true;
    setProblem(undefined);
    try {
      const current = () => active.current === session && !!key && connected && !!adapter?.connected &&
        adapter.publicKey?.toBase58() === key && sameConnection(settings, loadSettings());
      return await requestVerifiedSignature(settings, current, sign);
    } catch (error) {
      if (error instanceof SigningNetworkError && active.current) setProblem(error.message);
      throw error;
    } finally {
      inProgress.current = false;
    }
  }, [session, settings, key, adapter, connected]);
  const { signTransaction, signAllTransactions, sendTransaction } = wallet;
  const guarded = useMemo<Pick<WalletContextState, "signTransaction" | "signAllTransactions" | "sendTransaction">>(() => ({
    signTransaction: signTransaction && ((tx) => run(walletHandoff(tx, exact => signTransaction(exact)))),
    signAllTransactions: signAllTransactions && ((txs) => run(walletBatchHandoff(txs, exact => signAllTransactions(exact)))),
    sendTransaction: (tx, connection, opts) => run(walletHandoff(tx, exact => {
      if (connection.rpcEndpoint !== readEndpoint) throw new SigningNetworkError("session", settings.network);
      return sendTransaction(exact, connection, opts);
    })),
  }), [signTransaction, signAllTransactions, sendTransaction, run, readEndpoint, settings.network]);
  const value = useMemo<WalletContextState>(() => ({ ...wallet, ...guarded }), [wallet, guarded]);
  return <WalletContext.Provider value={value}>
    {children}
    {problem && <div className="os-signing-problem" role="alert" data-testid="signing-network">
      <span>{problem}</span>
      <button type="button" onClick={() => setProblem(undefined)}>Dismiss</button>
    </div>}
  </WalletContext.Provider>;
}
