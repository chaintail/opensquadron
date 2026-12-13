import { useMemo } from "react";
import { readWait } from "../../app/index.ts";
import { useSquadron, useDecisionProposals } from "../../data/api/index.ts";
import { useDevice, useDeviceRead } from "../members-change/device.ts";
import { readState, sameControlState } from "../members-change/engine.ts";
import type { Known } from "../members-change/engine.ts";
import { labeller } from "../members-change/model.ts";
import { oldRead, useNow } from "../members/shared.tsx";
import { readActivePolicy } from "../policy/active.ts";
import { AgentIssue } from "./client.ts";
import type { Agent } from "./client.ts";
import { blocker, memberOf, permission } from "./model.ts";
import type { Workspace } from "./workspace.ts";

export function useAuthority(work: Workspace, agent: Agent) {
  const { multisig, session, settings } = work;
  const key = session.wallet ?? null;
  const now = useNow(10_000);
  const squad = useSquadron({ multisig });
  const proposals = useDecisionProposals({ multisig });
  const hook = squad.data?.multisig === multisig ? squad.data : undefined;
  const known = useMemo<Known>(() => ({
    agentKeys: [...new Set([agent.key, ...(hook?.members.filter(m => m.kind === "agent").map(m => m.key) ?? [])])],
    vaultIndexes: hook?.vaults.map(v => v.index) ?? [0],
  }), [hook, agent.key]);
  const nameOf = useMemo(() => {
    const labels = new Map((hook?.members ?? []).flatMap(m => m.label ? [[m.key, m.label] as const] : []));
    labels.set(agent.key, agent.label);
    return labeller(labels);
  }, [hook, agent.key, agent.label]);
  const state = useDevice({ multisig, snapshot: hook, key });
  const device = state.status === "ready" && state.device.multisig === multisig ? state.device : null;
  const chain = useDeviceRead(device, known);
  const read = chain.state.status === "ready" ? chain.state.snapshot : undefined;
  const readAt = useMemo(() => read ? Date.now() : 0, [read]);
  const issue =
    state.status === "needsPair" ? "Choose two independent connections in Settings to verify permissions." :
    state.status === "ready" && !device ? "This connection returned a different squadron." :
    chain.state.status === "mismatch" ? "Connections disagree about the squadron. Refresh before continuing." :
    chain.state.status === "error" || readWait(squad).failed ? "Permissions couldn’t be checked. Refresh to try again." :
    !read || !hook ? "Checking permissions…" :
    read.multisig !== multisig || read.createKey !== hook.createKey ? "The squadron could not be matched." :
    oldRead(Math.min(readAt, squad.dataUpdatedAt), now) ? "Refresh to check the latest permissions." : null;
  const snapshot = !issue ? read : undefined;
  const permissions = permission(snapshot, agent);
  const me = memberOf(snapshot, key ?? undefined);
  const authorized = !!me && me.kind === "human" && key !== agent.key;
  const canPropose = authorized && me.initiate && !snapshot?.configAuthority;
  const rows = !readWait(proposals).failed && !oldRead(proposals.dataUpdatedAt, now) &&
    proposals.data?.every(row => row.multisig === multisig) ? proposals.data : undefined;
  const stopped = issue ?? (!authorized ? "Sign in with a current member wallet to manage this agent." :
    permissions.elevated ? "This key has extra permissions. Pause the agent and review its access." :
    !permissions.ok ? "The agent needs Propose permission before it can run." : null);
  const watchStop = stopped ?? blocker(snapshot, agent);

  /** Repeat the current member/limit checks before a privileged service change.
   * The same check only relaxes agent membership for a removal or initial invite. */
  async function verify(signal: AbortSignal, action: "membership" | "control" | "watch") {
    if (!authorized || !snapshot || !key || !device) throw new AgentIssue("changed");
    signal.throwIfAborted();
    const current = await readState(device, known, snapshot.slot).catch(() => { throw new AgentIssue("rpc"); });
    signal.throwIfAborted();
    if (!sameControlState(current, snapshot)) throw new AgentIssue("changed");
    if (action === "membership") {
      if (!canPropose || !rows) throw new AgentIssue("changed");
      return;
    }
    if (!permission(current, agent).ok) throw new AgentIssue("changed");
    if (action === "watch") {
      if (blocker(current, agent) || agent.approval?.state !== "approved") throw new AgentIssue("policy");
      const policy = await readActivePolicy(settings.serverUrl, multisig, current, signal, settings.network)
        .catch(() => { throw new AgentIssue("policy"); });
      if (!policy || policy.hash !== agent.approval.policyHash || policy.version !== agent.approval.version)
        throw new AgentIssue("policy");
    }
    signal.throwIfAborted();
  }
  function refresh() {
    chain.again();
    void squad.refetch();
    void proposals.refetch();
    void work.status.refetch();
  }
  return { now, key, known, nameOf, device, snapshot, permissions, issue, authorized, canPropose, rows,
    stopped, watchStop, verify, refresh };
}
export type Authority = ReturnType<typeof useAuthority>;
