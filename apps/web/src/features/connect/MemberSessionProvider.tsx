import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { SigningNetworkError, sameConnection } from "../../app/cluster.ts";
import { useIdentity } from "../../app/identity.tsx";
import { loadSettings, SETTINGS_ENV, useSettings } from "../../app/SettingsProvider.tsx";
import { HoldCreate } from "../create/HoldCreate.tsx";
import { memberDestination, MemberSessionError, prepareMemberReview } from "./memberSession.ts";
import type { ActiveMember, MemberFetch, MemberOff, MemberReview } from "./memberSession.ts";
import { onWalletChange, walletCurrent } from "./walletCurrent.ts";
import "./member-session.css";

export interface MemberSession {
  state: "off" | "disconnected" | "unsupported" | "idle" | "review" | "signing" | "active";
  reason: MemberOff | undefined;
  wallet: string | undefined;
  expiresAt: number | undefined;
  fetcher: MemberFetch | undefined;
  requestSignIn(): void;
  signOut(): void;
}

const Context = createContext<MemberSession | null>(null);

export function useMemberSession(): MemberSession {
  const session = useContext(Context);
  if (!session) throw new Error("MemberSessionProvider is missing.");
  return session;
}

export function memberUnavailable(reason: MemberOff | undefined): string {
  if (reason === "custom") return "Member sign-in is off for custom servers. You can still use your RPC connection.";
  if (reason === "insecure") return "Member sign-in needs a secure connection. You can still use your RPC connection.";
  return "No member server is configured. You can still use your RPC connection.";
}

type Attempt = { scope: object; controller: AbortController };
type View =
  | { attempt: Attempt; phase: "review" | "signing"; review: MemberReview; error?: string }
  | { attempt: Attempt; phase: "active"; member: ActiveMember };

/** A grant lives inside this boundary. A new account, adapter or connection gets a fresh scope. */
export function MemberSessionProvider({ children }: { children: ReactNode }) {
  const wallet = useWallet();
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const adapter = wallet.wallet?.adapter;
  const key = identity.mode === "wallet" && wallet.connected && !wallet.connecting && !wallet.disconnecting &&
    wallet.publicKey?.toBase58() === identity.key ? identity.key : undefined;
  const { signMessage } = wallet;
  const supported = Boolean(adapter && signMessage);
  const destination = memberDestination(window.location.origin, settings.serverUrl, SETTINGS_ENV.serverUrl);
  const scope = useMemo(() => ({}), [
    adapter, key, supported, settings.network, settings.serverUrl, settings.rpcPrimary, settings.rpcSecondary,
  ]);
  const mounted = useRef<object | null>(null);
  const active = useRef<Attempt | null>(null);
  const busy = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const [view, setView] = useState<View>();
  const showing = view?.attempt.scope === scope && view.attempt === active.current ? view : undefined;
  const cancel = useCallback(() => {
    const prior = active.current;
    active.current = null;
    prior?.controller.abort();
  }, []);
  const signOut = useCallback(() => {
    cancel();
    setView(undefined);
  }, [cancel]);

  useLayoutEffect(() => {
    mounted.current = scope;
    setView(undefined);
    const stop = onWalletChange(adapter, key, signOut);
    window.addEventListener("pagehide", signOut);
    return () => {
      stop();
      window.removeEventListener("pagehide", signOut);
      mounted.current = null;
      cancel();
    };
  }, [scope, signOut, cancel, adapter, key]);

  const current = useCallback(() => mounted.current === scope && walletCurrent(adapter, key) && sameConnection(settings, loadSettings()), [scope, adapter, key, settings]);

  const begin = useCallback((error?: string) => {
    if (!current() || !key || !supported || !memberDestination(window.location.origin, settings.serverUrl, SETTINGS_ENV.serverUrl).ok) return;
    const review = prepareMemberReview(settings, key, window.location.origin, SETTINGS_ENV.serverUrl);
    cancel();
    const attempt = { scope, controller: new AbortController() };
    active.current = attempt;
    setView({ phase: "review", review, attempt, error });
  }, [scope, current, settings, key, supported, cancel]);

  const requestSignIn = useCallback(() => {
    if (!active.current) begin();
  }, [begin]);

  const submit = async () => {
    if (showing?.phase !== "review" || !signMessage || busy.current || active.current !== showing.attempt) return;
    const { attempt, review } = showing;
    const valid = () => active.current === attempt && current();
    busy.current = true;
    setWaiting(true);
    setView({ attempt, review, phase: "signing" });
    try {
      const member = await review.exchange({
        signMessage, current: valid, signal: attempt.controller.signal,
        onEnd: () => { if (active.current === attempt) signOut(); },
      });
      if (valid()) setView({ attempt, phase: "active", member });
      else member.close();
    } catch (error) {
      if (valid()) begin(error instanceof SigningNetworkError || error instanceof MemberSessionError
        ? error.message : "Couldn’t finish sign-in. Please try again.");
      else if (active.current === attempt) signOut();
    } finally {
      busy.current = false;
      if (mounted.current) setWaiting(false);
    }
  };

  const member = showing?.phase === "active" ? showing.member : undefined;
  const state = !destination.ok ? "off" : !key ? "disconnected" : !supported ? "unsupported" : showing?.phase ?? "idle";
  const reason = destination.ok ? undefined : destination.reason;
  const value = useMemo<MemberSession>(() => ({
    state, reason, wallet: key, expiresAt: member?.expiresAt, fetcher: member?.fetcher, requestSignIn, signOut,
  }), [state, reason, key, member, requestSignIn, signOut]);
  return <Context.Provider value={value}>
    {children}
    {showing && showing.phase !== "active" && <Sheet open onClose={signOut} title="Sign in with your wallet"
      label="Sign in with your wallet" testId="member-sign-in">
      <div className="member-sign-in">
        <p>Sign one message to manage member services in this tab for up to 10 minutes. No transaction is sent.</p>
        <dl>
          <div><dt>Account</dt><dd className="os-t-mono">{showing.review.wallet}</dd></div>
          <div><dt>Network</dt><dd>{showing.review.network === "devnet" ? "Devnet" : "Mainnet"}</dd></div>
          <div><dt>Server</dt><dd>{showing.review.origin.server}</dd></div>
        </dl>
        <details>
          <summary>See the exact message</summary>
          <pre>{showing.review.message}</pre>
        </details>
        {showing.error && <p role="alert">{showing.error}</p>}
        {showing.phase === "signing"
          ? <p role="status">Checking the network and waiting for your wallet…</p>
          : <>
            {waiting && <p role="status">Finish the previous wallet request first.</p>}
            <HoldCreate label="Hold to sign in" accessible="Hold to sign in" testId="member-sign-hold"
              disabled={waiting} waitForSheet onConfirm={() => void submit()} />
          </>}
        <Button wide tone="line" onClick={signOut}>Cancel</Button>
      </div>
    </Sheet>}
  </Context.Provider>;
}
