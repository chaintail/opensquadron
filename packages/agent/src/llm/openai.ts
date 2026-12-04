/**
 * OpenAI-compatible provider: any server that speaks `POST <baseUrl>/chat/completions`, a local one or
 * the user's own key. The key is optional (a local server needs none) and is only ever sent as a bearer token.
 */
import type { LlmChoice, LlmWriteKind } from "@opensquadron/contracts/agentic";
import { postJson } from "./http.ts";
import type { HttpOptions } from "./http.ts";
import { CHOOSE_SYSTEM, WRITE_SYSTEM, chooseUser, parseReply, writeUser } from "./prompt.ts";
import type { NamedLlmProvider } from "./rule.ts";

export interface OpenAiCompatibleConfig extends HttpOptions {
  /** For example `http://127.0.0.1:11434/v1`. No trailing path beyond the version. */
  baseUrl: string;
  model: string;
  apiKey?: string;
}

function contentOf(reply: unknown): string {
  const choices = (reply as { choices?: unknown } | null)?.choices;
  const content = Array.isArray(choices)
    ? (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content
    : undefined;
  if (typeof content !== "string") throw new Error("model reply has no text");
  return content;
}

export function createOpenAiCompatibleProvider(config: OpenAiCompatibleConfig): NamedLlmProvider {
  const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers: Record<string, string> = config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
  const ask = async (system: string, user: string, maxTokens: number): Promise<string> =>
    contentOf(
      await postJson(
        url,
        headers,
        {
          model: config.model,
          temperature: 0,
          max_tokens: maxTokens,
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
