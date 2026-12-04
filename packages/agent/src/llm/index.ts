/**
 * @opensquadron/agent / llm: the model interface in rule mode, safe for browser bundles.
 *
 * `createRuleProvider` (provider `none`) chooses by rule order and writes from templates. `chooseOption`
 * applies a provider's reply only when it names an offered option. Providers that call a model are
 * exported from `@opensquadron/agent/server`.
 */
export { createRuleProvider, ruleChoice } from "./rule.ts";
export type { NamedLlmProvider } from "./rule.ts";
export { CODEX_CLI_PROVIDER_ID } from "./rule.ts";
export { renderTemplate } from "./templates.ts";
export { chooseOption } from "./choose.ts";
