/**
 * The OpenAI-compatible provider against the request and response shapes of OpenAI, OpenRouter and
 * DeepSeek. No network: a fetch function answers from the fixtures.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chooseOption } from "./index.ts";
import { BREACH_DECISION } from "./decision.ts";
import { createOpenAiCompatibleProvider, llmConfigFromEnv } from "./server.ts";
import type { FetchLike } from "./server.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function answering(text: string, status = 200): { fetch: FetchLike; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return Promise.resolve({ ok: status < 400, status, text: () => Promise.resolve(text) });
    },
  };
}

test("OpenAI: bearer key, max_completion_tokens, no temperature, model name as given", async () => {
  const a = answering(fixture("openai-chat.json"));
  const p = createOpenAiCompatibleProvider({ baseUrl: "https://api.openai.com/v1", model: "gpt-6-luna", apiKey: "k-openai", fetch: a.fetch });
  const c = await chooseOption(p, BREACH_DECISION);
  assert.deepEqual(c, { id: "close-sol-short-35", by: "model", reason: "Keeps the hedge inside its band with the smaller close.", model: "gpt-6-luna" });
  const s = a.sent[0]!;
  assert.equal(s.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(s.headers.authorization, "Bearer k-openai");
  assert.equal(s.body.model, "gpt-6-luna");
  assert.equal(s.body.max_completion_tokens, 300);
  assert.equal("max_tokens" in s.body, false);
  assert.equal("temperature" in s.body, false);
  assert.ok(!JSON.stringify(s.body).includes("k-openai"));
});

test("OpenRouter: vendor/model name, extra headers and fields, content as parts, fenced JSON", async () => {
  const a = answering(fixture("openrouter-chat.json"));
  const p = createOpenAiCompatibleProvider({
    baseUrl: "https://openrouter.ai/api/v1/",
    model: "deepseek/deepseek-v4-pro",
    apiKey: "k-or",
    headers: { "HTTP-Referer": "https://opensquadron.example", "X-Title": "OpenSquadron" },
    body: { reasoning: { effort: "low" }, model: "ignored", messages: [] },
    fetch: a.fetch,
  });
  const c = await chooseOption(p, BREACH_DECISION);
  assert.equal(c?.by, "model");
  assert.equal(c?.id, "close-sol-short-50");
  const s = a.sent[0]!;
  assert.equal(s.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(s.headers.authorization, "Bearer k-or");
  assert.equal(s.headers["HTTP-Referer"], "https://opensquadron.example");
  assert.equal(s.headers["content-type"], "application/json");
  assert.equal(s.body.model, "deepseek/deepseek-v4-pro");
  assert.deepEqual(s.body.reasoning, { effort: "low" });
  assert.equal(s.body.max_tokens, 300);
  assert.equal(s.body.temperature, 0);
  assert.equal((s.body.messages as unknown[]).length, 2);
});

test("OpenRouter: an error object under HTTP 200 is an error and rule order applies", async () => {
  const a = answering(fixture("openrouter-error.json"));
  const p = createOpenAiCompatibleProvider({ baseUrl: "https://openrouter.ai/api/v1", model: "m", apiKey: "k", fetch: a.fetch });
  await assert.rejects(p.choose(BREACH_DECISION), /no text/);
  const c = await chooseOption(p, BREACH_DECISION);
  assert.deepEqual(c && { id: c.id, by: c.by }, { id: "close-sol-short-50", by: "rule" });
});

test("DeepSeek: both base URL forms, content read and reasoning_content ignored", async () => {
  for (const base of ["https://api.deepseek.com", "https://api.deepseek.com/v1"]) {
    const a = answering(fixture("deepseek-chat.json"));
    const p = createOpenAiCompatibleProvider({ baseUrl: base, model: "deepseek-chat", apiKey: "k-ds", fetch: a.fetch });
    const c = await chooseOption(p, BREACH_DECISION);
    assert.equal(c?.id, "alert-only");
    assert.equal(c?.by, "model");
    assert.equal(a.sent[0]!.url, `${base}/chat/completions`);
    assert.equal(a.sent[0]!.headers.authorization, "Bearer k-ds");
    assert.equal(a.sent[0]!.body.max_tokens, 300);
  }
});

test("DeepSeek: a reply cut off inside reasoning has no content, so rule order applies", async () => {
  const a = answering(fixture("deepseek-reasoning-only.json"));
  const p = createOpenAiCompatibleProvider({ baseUrl: "https://api.deepseek.com", model: "deepseek-reasoner", apiKey: "k", fetch: a.fetch });
  const c = await chooseOption(p, BREACH_DECISION);
  assert.equal(c?.by, "rule");
});

test("a rejected key is an error that does not repeat the key", async () => {
  const a = answering('{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}', 401);
  const p = createOpenAiCompatibleProvider({ baseUrl: "https://api.openai.com/v1", model: "m", apiKey: "k-secret-value", fetch: a.fetch });
  await assert.rejects(p.choose(BREACH_DECISION), (e: Error) => /HTTP 401/.test(e.message) && !e.message.includes("k-secret-value"));
});

test("llmConfigFromEnv: none by default, named providers need their settings, unknown names are errors", () => {
  assert.deepEqual(llmConfigFromEnv({}), { provider: "none" });
  assert.deepEqual(llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "codex-cli" }), { provider: "codex-cli" });
  assert.deepEqual(
    llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "codex-cli", OPENSQUADRON_CODEX_COMMAND: "/opt/codex", OPENSQUADRON_LLM_TIMEOUT_MS: "5000", OPENSQUADRON_LLM_MODEL: "m" }),
    { provider: "codex-cli", command: "/opt/codex", model: "m", timeoutMs: 5000 },
  );
  assert.deepEqual(
    llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "openai-compatible", OPENSQUADRON_LLM_BASE_URL: "http://127.0.0.1:1/v1", OPENSQUADRON_LLM_MODEL: "m" }),
    { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", model: "m" },
  );
  assert.throws(() => llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "anthropic", OPENSQUADRON_LLM_MODEL: "m" }), /API_KEY/);
  assert.throws(() => llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "codex" }), /unknown/);
  assert.throws(() => llmConfigFromEnv({ OPENSQUADRON_LLM_PROVIDER: "codex-cli", OPENSQUADRON_LLM_TIMEOUT_MS: "-1" }), /positive/);
});
