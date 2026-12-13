import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet, WalletContext } from "@solana/wallet-adapter-react";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import type { Adapter } from "@solana/wallet-adapter-base";
import type { Network } from "./settings.ts";
import { watchSigningAccess, type SigningInput, type SigningOperation } from "./signingAccess.ts";
import { sessionSigner } from "./reviewSigner.ts";
import { loadSettings, useSettings } from "./SettingsProvider.tsx";
import { walletBatchHandoff, walletHandoff } from "./transactionGuard.ts";
import { requestVerifiedSignature, sameConnection, SigningNetworkError } from "./cluster.ts";

/** Retire synchronously, even if multiple wallet changes are batched in one render.
 * A later compatible connection gets a different callback for fresh reviews. */
function useSigningAccess(adapter: Adapter | undefined, key: string | undefined, connected: boolean,
  network: Network, operation: SigningOperation) {
  const [revision, retire] = useReducer((value: number) => value + 1, 0);
  const session = useMemo(() => ({ revision, adapter, key, connected, network, operation }),
    [revision, adapter, key, connected, network, operation]);
  const active = useRef<{ session: typeof session; access: ReturnType<typeof watchSigningAccess> } | null>(null);
  useLayoutEffect(() => {
    if (!adapter || !key || !connected) return;
    const access = watchSigningAccess(adapter, key, network, operation, retire);
    active.current = { session, access };
    return () => {
      active.current = null;
      access.stop();
    };
  }, [session, adapter, key, connected, network, operation]);
  return useCallback((txs?: readonly SigningInput[]) => {
    if (active.current?.session !== session) return "session";
    return active.current.access.refusal(txs);
  }, [session]);
}

/** One boundary for all web transaction features, including old callbacks in an open sheet. */
export function SigningBoundary({ children }: { children: ReactNode }) {
  const wallet = useWallet();
  const { settings, readEndpoint } = useSettings();
  const adapter = wallet.wallet?.adapter;
  const key = wallet.publicKey?.toBase58();
  const connected = wallet.connected && !wallet.disconnecting && !wallet.connecting;
  const [problem, setProblem] = useState<string>();
  const inProgress = useRef(false);
  // Changes to appearance or explorer selection must not end a signing review.
  const connection = useMemo(() => settings, [settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary]);
  const signAccess = useSigningAccess(adapter, key, connected, settings.network, "sign");
  const sendAccess = useSigningAccess(adapter, key, connected, settings.network, "send");
  const active = useRef<typeof connection | null>(null);
  useLayoutEffect(() => {
    active.current = connection;
    setProblem(undefined);
    return () => { active.current = null; };
  }, [connection, adapter, key, connected]);

  const run = useCallback(async <T,>(access: ReturnType<typeof useSigningAccess>, txs: readonly SigningInput[],
    invoke: (submitted: () => void) => Promise<T>): Promise<T> => {
    if (inProgress.current) throw new SigningNetworkError("busy", connection.network);
    inProgress.current = true;
    setProblem(undefined);
    let submitted = false;
    const issue = () => active.current !== connection || !sameConnection(connection, loadSettings()) ? "session" : access(txs);
    try {
      return await requestVerifiedSignature(connection, () => {
        const problem = issue();
        if (problem) throw new SigningNetworkError(problem, connection.network);
        return true;
      }, () => invoke(() => { submitted = true; }));
    } catch (error) {
      const refusal = submitted && issue() ? new SigningNetworkError("uncertain", connection.network) : error;
      if (refusal instanceof SigningNetworkError && active.current) setProblem(refusal.message);
      throw refusal;
    } finally {
      inProgress.current = false;
    }
  }, [connection]);
  const { signTransaction, signAllTransactions, sendTransaction } = wallet;
  const guarded = useMemo<Pick<WalletContextState, "signTransaction" | "signAllTransactions">>(() => ({
    signTransaction: signTransaction && sessionSigner(
      (tx, open) => run(txs => open && !open() ? "session" : signAccess(txs),
        [tx], walletHandoff(tx, exact => signTransaction(exact))),
      () => active.current === connection && sameConnection(connection, loadSettings()) && !signAccess(),
    ),
    signAllTransactions: signAllTransactions && ((txs) => run(signAccess, txs, walletBatchHandoff(txs, exact => signAllTransactions(exact)))),
  }), [signTransaction, signAllTransactions, run, signAccess]);
  const guardedSend = useCallback<WalletContextState["sendTransaction"]>((tx, target, opts) =>
    run(sendAccess, [tx], submitted => walletHandoff(tx, exact => {
      if (target.rpcEndpoint !== readEndpoint) throw new SigningNetworkError("session", connection.network);
      submitted();
      return sendTransaction(exact, target, opts);
    })()), [sendAccess, run, sendTransaction, readEndpoint, connection]);
  const value = useMemo<WalletContextState>(() => ({ ...wallet, ...guarded, sendTransaction: guardedSend }), [wallet, guarded, guardedSend]);
  return <WalletContext.Provider value={value}>
    {children}
    {problem && <div className="os-signing-problem" role="alert" data-testid="signing-network">
      <span>{problem}</span>
      <button type="button" onClick={() => setProblem(undefined)}>Dismiss</button>
    </div>}
  </WalletContext.Provider>;
}
