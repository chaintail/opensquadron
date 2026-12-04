/**
 * The development client: policies live in this browser's localStorage, one per squadron, so an
 * edit survives a reload as the server's copy would. Imported only behind `import.meta.env.DEV`.
 *
 * It applies the server's own refusals (`checkPolicy`): a policy whose hash, signer or signature is
 * wrong, or whose version does not rise, is not stored. It needs the squadron's members, which the
 * caller passes when it builds the client.
 */
import type { Address, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import { PolicyRefusedError, assertPolicy } from "@opensquadron/policy";
import type { AgentReads, PolicyClient } from "./client.ts";

export const POLICY_KEY = "opensquadron.dev.policy.v1";
export const AGENT_READS_STORE = "opensquadron.dev.policy-agent.v1";

type Snapshots = (multisig: Address) => Promise<SquadronSnapshot>;

function load<T>(key: string): Record<string, T> {
  try {
    const raw = window.localStorage.getItem(key);
    const v: unknown = raw === null ? {} : JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, T>) : {};
  } catch {
    return {};
  }
}

function save(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage unavailable (private mode): the policy lasts for this page only.
  }
}

export function createFixtureClient(snapshots?: Snapshots): PolicyClient {
  const memory: Record<string, Policy> = {};
  return {
    async read(multisig) {
      return memory[multisig] ?? load<Policy>(POLICY_KEY)[multisig] ?? null;
    },
    async write(multisig, policy) {
      const previous = memory[multisig] ?? load<Policy>(POLICY_KEY)[multisig];
      if (snapshots) {
        const snapshot = await snapshots(multisig);
        await assertPolicy(policy, { multisig, snapshot, ...(previous ? { previous } : {}) });
      } else if (previous && policy.version <= previous.version) {
        throw new PolicyRefusedError("VERSION_NOT_RISING", 409, "version does not rise");
      }
      memory[multisig] = policy;
      save(POLICY_KEY, { ...load<Policy>(POLICY_KEY), [multisig]: policy });
      return policy;
    },
    async agentReads(multisig): Promise<AgentReads | null> {
      return load<AgentReads>(AGENT_READS_STORE)[multisig] ?? null;
    },
  };
}
