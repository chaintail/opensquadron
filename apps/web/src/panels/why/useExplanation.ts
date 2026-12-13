import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  const generation = useRef(0);
  const start = useRef<(() => void) | null>(null);

  // Invalidate a previous reader synchronously with the commit. A queued callback
  // from an old scope cannot start work or publish a late private response.
  useLayoutEffect(() => {
    const id = ++generation.current;
    let current: AbortController | undefined;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(refresh);
      current?.abort();
      current = undefined;
    };
    const update = () => {
      if (generation.current !== id) return;
      stop();
      setResult(undefined);
      const valid = () => generation.current === id && !document.hidden && (expiresAt === undefined || Date.now() < expiresAt);
      if (!valid()) return;
      const operation = new AbortController();
      current = operation;
      queueMicrotask(async () => {
        if (operation.signal.aborted || !valid()) return;
        const view = await readExplanation(scope, operation.signal);
        if (operation.signal.aborted || !valid()) return;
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
    start.current = update;
    document.addEventListener("visibilitychange", update);
    return () => {
      ++generation.current;
      start.current = null;
      stop();
      document.removeEventListener("visibilitychange", update);
    };
  }, [scope, attempt, expiresAt, rosterRevoked, creatorChanged]);

  // Layout microtasks can run before React replays effects. Start from the
  // passive phase so the replay cancels the first operation before dispatch.
  useEffect(() => {
    start.current?.();
  }, [scope, attempt, expiresAt, rosterRevoked, creatorChanged]);

  const view: View = result?.scope === scope && (expiresAt === undefined || Date.now() < expiresAt)
    ? result.view : { kind: "checking" };
  return { view, session, retry };
}
