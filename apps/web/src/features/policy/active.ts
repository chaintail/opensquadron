import type { SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import type { Network } from "../../app/settings.ts";
import { isAddress } from "../../app/address.ts";
import { fixtureReader } from "./client.ts";
import { parsePolicy, readState, requireValid, verifyState } from "./protocol.ts";
import type { PolicyState } from "./protocol.ts";
import { serverClient } from "./serverClient.ts";

type Reference = Pick<Policy, "version" | "hash">;
const refs = new Map<string, Reference>();
const keyOf = (m: string, network: Network) => "opensquadron.policy.reference.v1." + network + "." + m;
const changed = "A previously verified policy is missing or changed. Check the server and review the latest version.";

/** Only a rollback guard. A stored reference never attests to a policy or permits signing. */
export function knownPolicy(multisig: string, network: Network): Reference | null {
  const key = keyOf(multisig, network);
  const prior = refs.get(key);
  try {
    const saved = localStorage.getItem(key);
    if (saved) {
      const { version, hash } = JSON.parse(saved) as Reference;
      if (Number.isSafeInteger(version) && version > 0 && typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) &&
        (!prior || version > prior.version)) refs.set(key, { version, hash });
    }
  } catch { /* Browser storage may be restricted. Preserve this tab’s reference. */ }
  const value = refs.get(key);
  return value ? { ...value } : null;
}

export function rememberActive(multisig: string, network: Network, policy: Policy | null) {
  const prior = knownPolicy(multisig, network);
  if (prior) requireValid(policy && (policy.version > prior.version ||
    (policy.version === prior.version && policy.hash === prior.hash)), changed);
  if (!policy || policy.version === prior?.version) return;
  const key = keyOf(multisig, network);
  const reference = { version: policy.version, hash: policy.hash };
  refs.set(key, reference);
  try { localStorage.setItem(key, JSON.stringify(reference)); } catch { /* same-tab fallback above */ }
}

export function checkActive(state: PolicyState, snapshot: SquadronSnapshot, network: Network): Policy | null {
  const { active, agent, pending } = state;
  rememberActive(snapshot.multisig, network, active);
  const status = agent?.approval;
  const blocked = "The current policy approval couldn’t be verified. Check Policy before signing.";
  requireValid(status?.state !== "invalid" && status?.state !== "unverified", blocked);
  if (active) {
    // One locally verified human signature suffices only for a one-vote squadron.
    requireValid(status ? status.state === "approved" : snapshot.threshold === 1, blocked);
  } else if (pending) {
    const now = Date.now();
    requireValid(pending.approval.state === "waitingForSignatures" && pending.approval.storedAt <= now &&
      pending.approval.expiresAt > now, blocked);
  }
  return active;
}

/** Always a new read against the current roster. Callers pin the reviewed hash independently. */
export async function readActivePolicy(serverUrl: string, multisig: string, snapshot: SquadronSnapshot, signal?: AbortSignal,
  network: Network = "mainnet-beta"): Promise<Policy | null> {
  requireValid(isAddress(multisig) && snapshot.multisig === multisig);
  const reader = fixtureReader();
  const deadline = AbortSignal.timeout(12_000);
  const scope = signal ? AbortSignal.any([signal, deadline]) : deadline;
  scope.throwIfAborted();
  let state: PolicyState;
  if (reader) {
    const policy = await reader.read(multisig, scope);
    state = { active: policy === null ? null : parsePolicy(policy), pending: null, agent: await reader.agentReads(multisig, scope) };
    await verifyState(state, multisig, snapshot);
  } else state = await readState(serverClient(serverUrl), multisig, snapshot, scope);
  scope.throwIfAborted();
  return checkActive(state, snapshot, network);
}
