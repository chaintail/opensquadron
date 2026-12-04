/**
 * The one agent decision the live check and the provider tests send: the policy breach of the agent run
 * fixture in `@opensquadron/contracts` (SOL hedge at 71.4% against a 50% limit) with three options.
 * Option figures are copied from that fixture; the model sees ids and summaries only.
 */
import type { LlmChoiceInput } from "@opensquadron/contracts/agentic";

export const BREACH_DECISION: LlmChoiceInput = {
  facts: {
    breach: { rule: "hedgeBand:SOL", current: "71.4", limit: "50", unit: "percent" },
    passing: ["runway", "singleAsset:JUP", "leverage", "agentDailyProposals", "threshold", "timeLock", "agentPermission"],
    prices: { SOL: "138.20", USDC: "1" },
  },
  options: [
    { id: "close-sol-short-50", summary: "Close 50% of the Jupiter SOL short (241.85 USD): SOL hedge 71.4% to 36.4%" },
    { id: "close-sol-short-35", summary: "Close 35% of the Jupiter SOL short (169.295 USD): SOL hedge 71.4% to 46.9%" },
    { id: "alert-only", summary: "Alert the team and leave the position as it is" },
  ],
};
