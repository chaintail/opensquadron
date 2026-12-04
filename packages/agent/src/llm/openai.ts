/**
 * OpenAI-compatible provider: any server that speaks `POST <baseUrl>/chat/completions`: a local one, OpenAI,
 * OpenRouter, DeepSeek or the user's own gateway. The key is optional (a local server needs none) and is
 * only ever sent as a bearer token.
 *
 * Differences between the services that are handled here:
 * - OpenAI (`api.openai.com`) takes `max_completion_tokens` and only the default temperature on its
 *   reasoning models, so for that host the token limit goes under that name and no temperature is sent.
 *   Every other server gets `max_tokens` and `temperature: 0`.
 * - OpenRouter takes the model as `<vendor>/<model>` and accepts the optional `HTTP-Referer` and `X-Title`
 *   headers (`headers`) and request fields such as `reasoning` (`body`). It can answer HTTP 200 with an
 *   `error` object and no `choices`; that is an error here.
 * - DeepSeek answers with `reasoning_content` beside `content`; only `content` is read. Its base URL is
 *   `https://api.deepseek.com` or `https://api.deepseek.com/v1`.
 * - `content` is a string, or on some gateways a list of `{ type: "text", text }` parts.
 */
import type { LlmChoice, LlmWriteKind } from "@opensquadron/contracts/agentic";
import { postJson } from "./http.ts";
import type { HttpOptions } from "./http.ts";
import { CHOOSE_SYSTEM, WRITE_SYSTEM, chooseUser, parseReply, writeUser } from "./prompt.ts";
import type { NamedLlmProvider } from "./rule.ts";

export interface OpenAiCompatibleConfig extends HttpOptions {
  /** For example `http://127.0.0.1:11434/v1`, `https://api.openai.com/v1`, `https://openrouter.ai/api/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Extra request headers, such as OpenRouter's `HTTP-Referer` and `X-Title`. Never the key. */
  headers?: Record<string, string>;
  /** Extra request fields, such as OpenRouter's `reasoning`. They cannot replace `model` or `messages`. */
  body?: Record<string, unknown>;
  /** Overrides the name the token limit goes under. Chosen from the base URL when absent. */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

function textFrom(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((p) => (p as { type?: unknown; text?: unknown } | null))
      .filter((p): p is { type?: unknown; text: string } => typeof p?.text === "string" && (p.type === undefined || p.type === "text"))
      .map((p) => p.text);
    if (parts.length > 0) return parts.join("");
  }
  return undefined;
}

function contentOf(reply: unknown): string {
  const choices = (reply as { choices?: unknown } | null)?.choices;
  const text = Array.isArray(choices) ? textFrom((choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content) : undefined;
  if (text === undefined || text.trim().length === 0) throw new Error("model reply has no text");
  return text;
}

function isOpenAiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

export function createOpenAiCompatibleProvider(config: OpenAiCompatibleConfig): NamedLlmProvider {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const openAi = isOpenAiHost(config.baseUrl);
  const limitField = config.maxTokensField ?? (openAi ? "max_completion_tokens" : "max_tokens");
  const headers: Record<string, string> = { ...(config.headers ?? {}), ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) };
  const ask = async (system: string, user: string, maxTokens: number): Promise<string> =>
    contentOf(
      await postJson(
        url,
        headers,
        {
          ...(config.body ?? {}),
          model: config.model,
          ...(openAi ? {} : { temperature: 0 }),
          [limitField]: maxTokens,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        },
        config,
      ),
    );
  return {
    providerId: "openai-compatible",
    model: config.model,
    async choose(input): Promise<LlmChoice> {
      const parsed = parseReply(await ask(CHOOSE_SYSTEM, chooseUser(input), 300));
      // The runner validates this against the offered ids; an unusable reply is passed on as is.
      return parsed as LlmChoice;
    },
    write: (kind: LlmWriteKind, facts: unknown) => ask(WRITE_SYSTEM, writeUser(kind, facts), 1200),
  };
}
