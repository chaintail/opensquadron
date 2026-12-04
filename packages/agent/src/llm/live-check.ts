/**
 * Live check for the model providers. Never run by the tests: it calls real endpoints and spends money.
 *
 *   # keys come from the environment only; load them into the environment of this one command
 *   OPENAI_API_KEY=... OPENROUTER_API_KEY=... DEEPSEEK_API_KEY=... node packages/agent/src/llm/live-check.ts
 *   node packages/agent/src/llm/live-check.ts codex      # the Codex command line on this machine, one request
 *
 * It sends the same agent decision (the policy breach of `decision.ts`, three options) to each model once and
 * prints one line per model: provider, model, option chosen, whether the reason parsed, latency, tokens in and
 * out. A provider whose key is not set is skipped. Each request asks for at most 300 output tokens, the run
 * stops at `OPENSQUADRON_LIVE_MAX_REQUESTS` requests (default and ceiling 20), and keys are never printed.
 */
import { BREACH_DECISION } from "./decision.ts";
import { createCodexCliProvider } from "./codex.ts";
import { createOpenAiCompatibleProvider } from "./openai.ts";
import type { FetchLike } from "./http.ts";
import type { NamedLlmProvider } from "./rule.ts";

const OPENROUTER_HEADERS = { "X-Title": "OpenSquadron live check" };

interface Target {
  label: string;
  baseUrl: string;
  keyVar: string;
  models: string[];
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** The models of the agent observatory comparison (its harness profiles and price table), small ones first. */
const TARGETS: Target[] = [
  { label: "openai", baseUrl: "https://api.openai.com/v1", keyVar: "OPENAI_API_KEY", models: ["gpt-6-luna", "gpt-6.1-terra"] },
  {
    label: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyVar: "OPENROUTER_API_KEY",
    models: ["z-ai/glm-5.3-flash", "qwen/qwen3.5-flash-02-23", "deepseek/deepseek-v4-pro", "moonshotai/kimi-k3"],
    headers: OPENROUTER_HEADERS,
    body: { reasoning: { effort: "low" } },
  },
  { label: "deepseek", baseUrl: "https://api.deepseek.com", keyVar: "DEEPSEEK_API_KEY", models: ["deepseek-chat"] },
];

const cap = Math.min(20, Math.max(1, Number(process.env.OPENSQUADRON_LIVE_MAX_REQUESTS ?? 20) || 20));
let requests = 0;
let usage: { in: number | null; out: number | null } = { in: null, out: null };

const countingFetch: FetchLike = async (url, init) => {
  if (requests >= cap) throw new Error(`request cap of ${cap} reached`);
  requests += 1;
  const res = await fetch(url, init);
  const text = await res.text();
  try {
    const u = (JSON.parse(text) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
    usage = { in: typeof u?.prompt_tokens === "number" ? u.prompt_tokens : null, out: typeof u?.completion_tokens === "number" ? u.completion_tokens : null };
  } catch {
    // not JSON; the provider reports it
  }
  return { ok: res.ok, status: res.status, text: () => Promise.resolve(text) };
};

async function check(provider: string, model: string, p: NamedLlmProvider): Promise<void> {
  usage = { in: null, out: null };
  const t0 = Date.now();
  let option = "none";
  let reason = "no";
  let note = "";
  try {
    const c = (await p.choose(BREACH_DECISION)) as { id?: unknown; reason?: unknown } | null;
    const offered = BREACH_DECISION.options.some((o) => o.id === c?.id);
    option = typeof c?.id === "string" ? (offered ? c.id : "not offered") : "none";
    reason = typeof c?.reason === "string" && c.reason.trim().length > 0 ? "yes" : "no";
  } catch (e) {
    note = ` error="${(e as Error).message.replace(/\s+/g, " ").slice(0, 120)}"`;
  }
  const ms = Date.now() - t0;
  console.log(`${provider} | ${model} | option=${option} | reason parsed=${reason} | ${ms} ms | tokens in=${usage.in ?? "n/a"} out=${usage.out ?? "n/a"}${note}`);
}

if (process.argv[2] === "codex") {
  await check("codex-cli", "default", createCodexCliProvider());
} else {
  for (const t of TARGETS) {
    const apiKey = process.env[t.keyVar];
    if (!apiKey) {
      console.log(`${t.label} | skipped: ${t.keyVar} is not set`);
      continue;
    }
    for (const model of t.models) {
      if (requests >= cap) break;
      const p = createOpenAiCompatibleProvider({
        baseUrl: t.baseUrl, model, apiKey, fetch: countingFetch, timeoutMs: 60_000,
        ...(t.headers ? { headers: t.headers } : {}), ...(t.body ? { body: t.body } : {}),
      });
      await check(t.label, model, p);
    }
  }
  console.log(`requests sent: ${requests} (cap ${cap})`);
}
