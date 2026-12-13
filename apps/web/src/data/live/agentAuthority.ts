import type { Address, ConfigAction, SquadronSnapshot } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";
import type { Network, Settings } from "../../app/settings.ts";
import { memberDestination } from "../../features/connect/memberSession.ts";

export type RoleScope = { network: Network; origin: string; multisig: Address };
export type RoleCheck = {
  state: "standalone" | "checked" | "unavailable";
  /** A registry can only restrict an action. It can never confer an on-chain permission. */
  keys: readonly Address[];
};
type Request = (url: string, init?: RequestInit) => Promise<Response>;

export function roleScope(settings: Pick<Settings, "network" | "serverUrl">, multisig: string,
  app = globalThis.location?.origin ?? "", builtIn = import.meta.env?.VITE_SERVER_URL ?? ""): RoleScope {
  const server = memberDestination(app, settings.serverUrl, builtIn);
  return { multisig, network: settings.network, origin: settings.network === "mainnet-beta" && server.ok &&
    isAddress(multisig) ? server.origin.server : "" };
}

// Retain public keys seen in this tab even if a subsequent status check times out or the server changes.
// No profile, wallet address, permission or server credential is persisted.
const observed = new Map<string, Set<string>>();
export function rememberAgent(scope: RoleScope, key: Address) {
  if (!scope.origin || scope.network !== "mainnet-beta" || !isAddress(scope.multisig) ||
      !isAddress(key) || key === scope.multisig) return;
  const keys = observed.get(scope.multisig) ?? new Set<string>();
  keys.add(key);
  observed.set(scope.multisig, keys);
}

export function previousAgents(scope: Pick<RoleScope, "network" | "multisig">): Address[] {
  return scope.network === "mainnet-beta" ? [...observed.get(scope.multisig) ?? []] : [];
}

/** Only role-sensitive views and authority changes need this optional public check.
 * Presentation only. Signing never calls this service or relies on a reply from it. */
export async function readRoles(scope: RoleScope, signal: AbortSignal, request: Request = globalThis.fetch): Promise<RoleCheck> {
  signal.throwIfAborted();
  const result = (state: RoleCheck["state"]): RoleCheck => ({ state, keys: previousAgents(scope) });
  if (!scope.origin || scope.network !== "mainnet-beta") return result("standalone");
  try {
    const { agentClient, AgentIssue } = await import("../../features/agents/client.ts");
    try {
      const profile = await agentClient(scope.origin, scope.multisig, undefined, request)
        .status(AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
      signal.throwIfAborted();
      if (profile) rememberAgent(scope, profile.key);
      return result("checked");
    } catch (error) {
      if (error instanceof AgentIssue && (error.issue === "notOffered" || error.issue === "unconfigured")) {
        return result("standalone");
      }
      throw error;
    }
  } catch {
    signal.throwIfAborted();
    return result("unavailable");
  }
}

export function withAgentKeys(snapshot: SquadronSnapshot, keys: readonly string[]): SquadronSnapshot {
  if (!keys.length || !snapshot.members.some(m => m.kind !== "agent" && keys.includes(m.key))) return snapshot;
  return { ...snapshot, members: snapshot.members.map(m => keys.includes(m.key) ? { ...m, kind: "agent" } : m) };
}

export function authorityKeys(actions: readonly ConfigAction[]): Address[] {
  return actions.flatMap(action => {
    if (action.op === "addSpendingLimit") return action.members;
    if (action.op === "addMember" && (action.newMember.vote || action.newMember.execute)) return [action.newMember.key];
    return [];
  });
}

export const AGENT_GRANT = "An agent can propose only. Remove its voting, execution or direct spending access before continuing.";
export const ROLE_UNAVAILABLE = "Couldn’t check the squadron’s registered agent. Verify who controls each key before granting access.";

/** A local constraint on the choices shown for review. Never consult a server when signing. */
export function grantProblem(actions: readonly ConfigAction[], known: readonly Address[]): string | null {
  return authorityKeys(actions).some(key => known.includes(key)) ? AGENT_GRANT : null;
}
