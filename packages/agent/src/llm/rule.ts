/**
 * Rule mode, provider id `none`: choice by rule order, text from templates. Needs no key and no network.
 */
import type { LlmChoice, LlmChoiceInput, LlmProvider, LlmProviderId, LlmWriteKind } from "@opensquadron/contracts/agentic";
import { renderTemplate } from "./templates.ts";

/**
 * The provider that runs the Codex command line on the host. It is selected only by explicit
 * configuration and is not one of the contract's `LlmProviderId` values.
 */
export const CODEX_CLI_PROVIDER_ID = "codex-cli";

/** An `LlmProvider` that says which provider it is and, for a model, which model. */
export interface NamedLlmProvider extends LlmProvider {
  readonly providerId: LlmProviderId | typeof CODEX_CLI_PROVIDER_ID;
  readonly model?: string;
}

const REASON_MAX = 1000;

/** The rule-order choice: the first option the sizers offered. Throws when there is no option. */
export function ruleChoice(input: LlmChoiceInput): LlmChoice {
  const first = input.options[0];
  if (first === undefined) throw new Error("ruleChoice: no options to choose from");
  const n = input.options.length;
  const reason = `Rule order: ${first.id} comes first of ${n} ${n === 1 ? "option" : "options"}. ${first.summary}`;
  return { id: first.id, reason: reason.length > REASON_MAX ? `${reason.slice(0, REASON_MAX - 1)}…` : reason };
}

export function createRuleProvider(): NamedLlmProvider {
  return {
    providerId: "none",
    choose: (input) => Promise.resolve(ruleChoice(input)),
    write: (kind: LlmWriteKind, facts: unknown) => Promise.resolve(renderTemplate(kind, facts)),
  };
}
