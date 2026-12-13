import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { rememberAgent, roleScope } from "../../data/live/agentAuthority.ts";
import { useSettings } from "../../app/index.ts";
import { useMemberSession } from "../connect/MemberSessionProvider.tsx";
import { AgentIssue, agentClient } from "./client.ts";

let grantSerial = 0;

// Only a continuous view may reuse a member response. A wallet prompt can
// also hide the page, so keep approval dialogs and pending operations intact.
function useReadWindow() {
  const [view, setView] = useState(() => document.visibilityState === "hidden" ? null : ++grantSerial);
  useEffect(() => {
    const hide = () => setView(null);
    const update = () => setView(document.visibilityState === "hidden" ? null : ++grantSerial);
    const restore = (event: PageTransitionEvent) => { if (event.persisted) update(); };
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    setView(current => document.visibilityState === "hidden" ? null : current ?? ++grantSerial);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  return view;
}

/** Public status is scoped by squadron and endpoint. Notes and records only
 * live while a member is viewing them under the same in-memory grant. */
export function useWorkspace(multisig: string) {
  const { settings } = useSettings();
  const readWindow = useReadWindow();
  const session = useMemberSession();
  const { serverUrl: server, network } = settings;
  const agentUrl = session.state !== "off" && network === "mainnet-beta" ? server : "";
  const client = useMemo(() => agentUrl ? agentClient(agentUrl, multisig, session.fetcher) : null,
    [agentUrl, multisig, session.fetcher]);
  const scope = useMemo(() => ++grantSerial, [client, session.wallet, session.fetcher, settings.rpcPrimary, settings.rpcSecondary]);
  const status = useQuery({
    queryKey: ["agent-status", multisig, agentUrl, scope],
    queryFn: async ({ signal }) => {
      const profile = await client!.status(signal);
      signal.throwIfAborted();
      if (profile) rememberAgent(roleScope(settings, multisig), profile.key);
      return profile;
    },
    retry: false, enabled: !!client, gcTime: 0, staleTime: 0, refetchInterval: 45_000,
  });
  const issue = status.error instanceof AgentIssue ? status.error.issue : null;
  const privateAccess = !!client && !!session.fetcher && session.state === "active" &&
    !status.isPending && (!status.isError || issue === "unconfigured" || issue === "rpc");
  const base = "/s/" + multisig;
  return {
    multisig, base, root: base + "/agents", client, session, settings, scope, status, readWindow,
    issue, agent: status.isSuccess ? status.data : null, privateAccess,
  };
}
export type Workspace = ReturnType<typeof useWorkspace>;

/** A dialog owns at most one in-flight mutation. Navigation, wallet changes
 * and expiry invalidate both the request and its eventual UI response. */
export function useOperation(scope: number) {
  const busy = useRef<AbortController | null>(null);
  useEffect(() => () => {
    const job = busy.current;
    busy.current = null;
    job?.abort();
  }, [scope]);
  return async function run<T>(task: (signal: AbortSignal) => Promise<T>, success: (value: T) => void, failed: (e: unknown) => void) {
    if (busy.current) return;
    const current = new AbortController();
    busy.current = current;
    try {
      const result = await task(current.signal);
      if (busy.current === current && !current.signal.aborted) success(result);
    } catch (error) {
      if (busy.current === current && !current.signal.aborted) failed(error);
    } finally {
      if (busy.current === current) busy.current = null;
    }
  };
}
