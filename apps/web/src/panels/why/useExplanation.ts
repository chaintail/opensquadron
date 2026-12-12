import { useLayoutEffect, useMemo, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { ProposalView } from "@opensquadron/contracts";
import { SETTINGS_ENV, useSettings } from "../../app/SettingsProvider.tsx";
import { useSquadron } from "../../data/api/index.ts";
import { useMemberSession } from "../../features/connect/MemberSessionProvider.tsx";
import { readExplanation } from "./service.ts";
import type { Explanation, ReaderScope } from "./service.ts";

type View = Explanation | { kind: "checking" };
type Result = { scope: ReaderScope; view: View };

export function useExplanation(proposal: ProposalView) {
  const { settings } = useSettings();
  const session = useMemberSession();
  const adapter = useWallet().wallet?.adapter;
  const squad = useSquadron({ multisig: proposal.multisig });
  const member = session.wallet && squad.data?.members.find(m => m.key === session.wallet);
  const creator = squad.data?.members.find(m => m.key === proposal.creator);
  const { wallet, expiresAt, fetcher } = session;
  const rosterRevoked = !!(squad.data && wallet && !member);
  const creatorChanged = !!(squad.data && (!creator?.initiate || creator.vote || creator.execute));
  // This object is a render-time guard as well as the effect lifetime. A replacement grant,
  // wallet, account, proposal, roster or endpoint cannot paint the preceding private record.
  const scope = useMemo((): ReaderScope => ({
    proposal, settings, wallet, member: rosterRevoked || creatorChanged ? undefined : fetcher,
    appOrigin: window.location.origin, configuredServer: SETTINGS_ENV.serverUrl,
  }), [adapter, wallet, expiresAt, fetcher, member, creator, rosterRevoked, creatorChanged, proposal, settings]);
  const [result, setResult] = useState<Result>();
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setResult(undefined); setAttempt(n => n + 1); };

  useLayoutEffect(() => {
    let current: AbortController | undefined;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const stop = () => {
      clearTimeout(refresh);
      current?.abort();
      current = undefined;
    };
    const update = () => {
      stop();
      setResult(undefined);
      if (closed || document.hidden || (expiresAt !== undefined && Date.now() >= expiresAt)) return;
      const operation = new AbortController();
      current = operation;
      // Coalesce the setup/cleanup pass in development StrictMode.
      queueMicrotask(async () => {
        if (operation.signal.aborted) return;
        const view = await readExplanation(scope, operation.signal);
        if (operation.signal.aborted || (expiresAt !== undefined && Date.now() >= expiresAt)) return;
        if (view.kind === "signIn" && (rosterRevoked || creatorChanged)) {
          setResult({ scope, view: { kind: rosterRevoked ? "membership" : "unverified" } });
          return;
        }
        setResult({ scope, view });
        // Sessions expire independently of roster changes. Refresh while visible so removal on
        // chain or a revoked server grant cannot leave a private run open for the session lifetime.
        if (view.kind === "ready") refresh = setTimeout(update, 60_000);
      });
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      closed = true;
      stop();
      document.removeEventListener("visibilitychange", update);
    };
  }, [scope, attempt, expiresAt, rosterRevoked, creatorChanged]);

  const view: View = result?.scope === scope && (expiresAt === undefined || Date.now() < expiresAt)
    ? result.view : { kind: "checking" };
  return { view, session, retry };
}
