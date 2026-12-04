/**
 * Browser test support for the "Why" panel: the harness URL for a named scenario and the keys and
 * clock of the fixture squadron, shared with the proposals checks.
 */
export { KEYS, MULTISIG, OBSERVED_AT, PINNED_NOW, WALLET_NAME, injectWallet, injectWatch } from "../../../features/proposals/tests/support.ts";
import { MULTISIG } from "../../../features/proposals/tests/support.ts";

export type Scenario = "default" | "swap" | "longReason" | "stale" | "loading" | "error" | "empty";

/** The agent proposal of the fixture squadron, and the swap one the `swap` scenario turns into an agent's. */
export const AGENT_PROPOSAL = "6";
export const SWAP_PROPOSAL = "5";
/** Proposals no agent made: a transfer with a memo of its own, a hedge, an unknown instruction. */
export const HUMAN_PROPOSALS = ["2", "4", "7"] as const;

export const urlFor = (scenario: Scenario, index: string): string =>
  `/src/panels/why/tests/harness.html?scenario=${scenario}&at=${encodeURIComponent(`/s/${MULTISIG}/proposals/${index}`)}`;
