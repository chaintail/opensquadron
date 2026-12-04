/**
 * Anthropic provider: `POST <baseUrl>/v1/messages`. The key is required and only ever sent as `x-api-key`.
 */
import type { LlmChoice, LlmWriteKind } from "@opensquadron/contracts/agentic";
import { postJson } from "./http.ts";
import type { HttpOptions } from "./http.ts";
import { CHOOSE_SYSTEM, WRITE_SYSTEM, chooseUser, parseReply, writeUser } from "./prompt.ts";
import type { NamedLlmProvider } from "./rule.ts";

export interface AnthropicConfig extends HttpOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";

function textOf(reply: unknown): string {
  const content = (reply as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) {
    const text = content
      .filter((b): b is { type: string; text: string } => (b as { type?: unknown })?.type === "text" && typeof (b as { text?: unknown }).text === "string")
      .map((b) => b.text)
      .join("");
    if (text.length > 0) return text;
  }
  throw new Error("model reply has no text");
}

export function createAnthropicProvider(config: AnthropicConfig): NamedLlmProvider {
  if (!config.apiKey) throw new Error("anthropic provider needs an apiKey");
  const url = `${(config.baseUrl ?? ANTHROPIC_BASE_URL).replace(/\/+$/, "")}/v1/messages`;
  const headers = { "x-api-key": config.apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const ask = async (system: string, user: string, maxTokens: number): Promise<string> =>
    textOf(await postJson(url, headers, { model: config.model, max_tokens: maxTokens, temperature: 0, system, messages: [{ role: "user", content: user }] }, config));
  return {
    providerId: "anthropic",
    model: config.model,
    async choose(input): Promise<LlmChoice> {
      return parseReply(await ask(CHOOSE_SYSTEM, chooseUser(input), 300)) as LlmChoice;
    },
    write: (kind: LlmWriteKind, facts: unknown) => ask(WRITE_SYSTEM, writeUser(kind, facts), 1200),
  };
}
