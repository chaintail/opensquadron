/**
 * Provider selection from configuration. A model provider that fails when writing falls back to the
 * template, so a briefing or an audit note is never lost to a model outage.
 */
import type { LlmProviderId } from "@opensquadron/contracts/agentic";
import { createAnthropicProvider } from "./anthropic.ts";
import type { AnthropicConfig } from "./anthropic.ts";
import { createCodexCliProvider } from "./codex.ts";
import type { CodexCliConfig } from "./codex.ts";
import { createOpenAiCompatibleProvider } from "./openai.ts";
import type { OpenAiCompatibleConfig } from "./openai.ts";
import { createRuleProvider } from "./rule.ts";
import type { NamedLlmProvider } from "./rule.ts";
import { renderTemplate } from "./templates.ts";

export type LlmConfig =
  | { provider: Extract<LlmProviderId, "none"> }
  | ({ provider: Extract<LlmProviderId, "openai-compatible"> } & OpenAiCompatibleConfig)
  | ({ provider: Extract<LlmProviderId, "anthropic"> } & AnthropicConfig)
  | ({ provider: "codex-cli" } & CodexCliConfig);

export function createLlmProvider(config: LlmConfig): NamedLlmProvider {
  if (config.provider === "none") return createRuleProvider();
  const inner =
    config.provider === "anthropic"
      ? createAnthropicProvider(config)
      : config.provider === "codex-cli"
        ? createCodexCliProvider(config)
        : createOpenAiCompatibleProvider(config);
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

/**
 * Reads the provider from environment variables. Unset or `none` is rule mode. Any other value must be
 * named exactly; an unknown name is an error, never a quiet fall back.
 *
 *   OPENSQUADRON_LLM_PROVIDER = none | openai-compatible | anthropic | codex-cli
 *   OPENSQUADRON_LLM_MODEL, OPENSQUADRON_LLM_API_KEY, OPENSQUADRON_LLM_BASE_URL, OPENSQUADRON_LLM_TIMEOUT_MS
 *   OPENSQUADRON_CODEX_COMMAND (codex-cli only; default `codex`)
 */
export function llmConfigFromEnv(env: Record<string, string | undefined>): LlmConfig {
  const provider = env.OPENSQUADRON_LLM_PROVIDER ?? "none";
  const model = env.OPENSQUADRON_LLM_MODEL;
  const apiKey = env.OPENSQUADRON_LLM_API_KEY;
  const timeout = env.OPENSQUADRON_LLM_TIMEOUT_MS;
  const timeoutMs = timeout === undefined ? undefined : Number(timeout);
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0)) throw new Error("OPENSQUADRON_LLM_TIMEOUT_MS must be a positive integer");
  const t = timeoutMs === undefined ? {} : { timeoutMs };
  if (provider === "none") return { provider };
  if (provider === "codex-cli") {
    const command = env.OPENSQUADRON_CODEX_COMMAND;
    return { provider, ...(command ? { command } : {}), ...(model ? { model } : {}), ...t };
  }
  if (provider !== "anthropic" && provider !== "openai-compatible") throw new Error(`unknown OPENSQUADRON_LLM_PROVIDER "${provider.slice(0, 40)}"`);
  if (!model) throw new Error(`${provider} needs OPENSQUADRON_LLM_MODEL`);
  if (provider === "anthropic") {
    if (!apiKey) throw new Error("anthropic needs OPENSQUADRON_LLM_API_KEY");
    return { provider, apiKey, model, ...t };
  }
  const baseUrl = env.OPENSQUADRON_LLM_BASE_URL;
  if (!baseUrl) throw new Error("openai-compatible needs OPENSQUADRON_LLM_BASE_URL");
  return { provider, baseUrl, model, ...(apiKey ? { apiKey } : {}), ...t };
}
