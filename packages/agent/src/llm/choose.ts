/**
 * The choice step the runner uses: ask the provider, accept only an offered option id, otherwise apply
 * rule order. A model never reaches an amount; it returns an id and a reason.
 */
import { acceptChoice } from "@opensquadron/contracts/agentic";
import type { AgentRunChoice, LlmChoiceInput, LlmProvider } from "@opensquadron/contracts/agentic";
import { ruleChoice } from "./rule.ts";
import type { NamedLlmProvider } from "./rule.ts";

/**
 * Returns the record of the choice, or null when there is no option. A provider that throws, returns
 * something that does not parse, or returns an id that was not offered is ignored and rule order applies.
 */
export async function chooseOption(provider: LlmProvider | NamedLlmProvider, input: LlmChoiceInput): Promise<AgentRunChoice | null> {
  if (input.options.length === 0) return null;
  const named = provider as Partial<NamedLlmProvider>;
  if (named.providerId !== "none") {
    let reply: unknown;
    try {
      reply = await provider.choose(input);
    } catch {
      reply = undefined;
    }
    const accepted = acceptChoice(input.options, reply);
    if (accepted !== null) {
      const model = named.model;
      return { id: accepted.id, by: "model", reason: accepted.reason, ...(model === undefined ? {} : { model }) };
    }
  }
  const rule = ruleChoice(input);
  return { id: rule.id, by: "rule", reason: rule.reason };
}
