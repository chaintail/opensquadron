/**
 * What S23 reads and writes outside the core data hooks. `usePolicy` and `useAgent` are named by
 * `AGENTIC_DATA_HOOKS` in the contracts but the web data layer (`src/data/api`) has no hook for them
 * yet; until it does, this client is the bridge, and `usePolicy.ts` wraps it as a hook of the same
 * name and result. Moving to the data layer is a change of import in this folder and nothing else.
 *
 * Development builds use the local client (`fixtureClient.ts`, imported only behind
 * `import.meta.env.DEV`); release builds use the server client.
 */
import type { Address } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";

/** A route-level 404 does not establish whether a policy exists. */
export class PolicyUnavailable extends Error {
  readonly notOffered: boolean;

  constructor(code: unknown) {
    super("Server answered 404");
    this.notOffered = code === "AGENT_NOT_OFFERED";
  }
}

/** The policy the agent's last run read: its hash, and its version when the server knows it. */
export interface AgentReads {
  hash: string;
  version?: number;
}

export interface PolicyClient {
  /** The current member-signed policy, or null when the squadron has none. */
  read(multisig: Address): Promise<Policy | null>;
  /** Stores a policy a member signed; the server checks hash, signer and version before it keeps it. */
  write(multisig: Address, policy: Policy): Promise<Policy>;
  /** The policy the agent's last run used; null when the agent has not run. */
  agentReads(multisig: Address): Promise<AgentReads | null>;
}

let injected: PolicyClient | null = null;
let resolved: Promise<PolicyClient> | null = null;

/** Replaces the client for one page: the test page uses this seam. */
export function setPolicyClient(client: PolicyClient | null): void {
  injected = client;
  resolved = null;
}

async function resolve(): Promise<PolicyClient> {
  if (injected) return injected;
  resolved ??= (async () => {
    if (import.meta.env.DEV) return (await import("./fixtureClient.ts")).createFixtureClient();
    const { serverClient } = await import("./serverClient.ts");
    const { loadSettings } = await import("../../app/SettingsProvider.tsx");
    return serverClient(loadSettings().serverUrl);
  })();
  return resolved;
}

/** The client every hook calls; it resolves the real one on first use. */
export const policyClient: PolicyClient = {
  read: async (m) => (await resolve()).read(m),
  write: async (m, p) => (await resolve()).write(m, p),
  agentReads: async (m) => (await resolve()).agentReads(m),
};
