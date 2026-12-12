import type { Address, Ix, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import type { Settings } from "../../app/settings.ts";
import { Stop } from "./quote.ts";
import { knownPolicy, readActivePolicy } from "../policy/active.ts";

export const POLICY_ERROR = "The squadron policy could not be verified. Refresh the quote before proposing.";
export const LOCAL_ONLY = "No server connected. Only on-chain checks and this device’s tolerance apply.";

export interface SwapPolicySubject {
  input: { multisig: Address };
  snapshot: SquadronSnapshot;
  built: { plan: { instructions: readonly Ix[] }; dexProgramIds: readonly Address[] };
}

export function policyIdentity(policy: Policy | null) {
  return policy ? policy.version + "/" + policy.hash : null;
}

export async function swapPolicy(settings: Settings, quote: SwapPolicySubject, signal?: AbortSignal): Promise<Policy | null> {
  const { multisig } = quote.input;
  const { serverUrl, network } = settings;
  const remembered = knownPolicy(multisig, network);
  if (!serverUrl) {
    if (remembered) throw new Stop("Reconnect the policy server to verify this squadron’s rules.");
    return null;
  }
  let active: Policy | null;
  try {
    active = await readActivePolicy(serverUrl, multisig, quote.snapshot, signal, network);
  } catch {
    throw new Stop(POLICY_ERROR);
  }
  if (!active && (remembered || knownPolicy(multisig, network))) throw new Stop(POLICY_ERROR);
  const allowed = active?.allowedPrograms;
  if (allowed) {
    const programs = [...quote.built.plan.instructions.map(i => i.programId), ...quote.built.dexProgramIds];
    if (programs.some(program => !allowed.includes(program))) {
      throw new Stop("This route uses a program outside the squadron policy.");
    }
  }
  return active;
}

export async function checkSwapPolicy(settings: Settings, quote: SwapPolicySubject, expected: string | null) {
  const current = await swapPolicy(settings, quote);
  if (policyIdentity(current) !== expected) throw new Stop("The squadron policy changed. Refresh the quote and review again.");
}
