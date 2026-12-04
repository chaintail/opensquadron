/**
 * Provider selection from configuration. A model provider that fails when writing falls back to the
 * template, so a briefing or an audit note is never lost to a model outage.
 */
import type { LlmProviderId } from "@opensquadron/contracts/agentic";
import { createAnthropicProvider } from "./anthropic.ts";
import type { AnthropicConfig } from "./anthropic.ts";
import { createOpenAiCompatibleProvider } from "./openai.ts";
import type { OpenAiCompatibleConfig } from "./openai.ts";
import { createRuleProvider } from "./rule.ts";
import type { NamedLlmProvider } from "./rule.ts";
import { renderTemplate } from "./templates.ts";

export type LlmConfig =
  | { provider: Extract<LlmProviderId, "none"> }
  | ({ provider: Extract<LlmProviderId, "openai-compatible"> } & OpenAiCompatibleConfig)
  | ({ provider: Extract<LlmProviderId, "anthropic"> } & AnthropicConfig);

export function createLlmProvider(config: LlmConfig): NamedLlmProvider {
  if (config.provider === "none") return createRuleProvider();
  const inner = config.provider === "anthropic" ? createAnthropicProvider(config) : createOpenAiCompatibleProvider(config);
  return {
    ...inner,
    async write(kind, facts) {
      try {
        const text = (await inner.write(kind, facts)).trim();
        if (text.length > 0) return text;
      } catch {
        // fall through to the template
      }
      return renderTemplate(kind, facts);
    },
  };
}
