/**
 * Live check for the model providers. Not part of the test run: it calls a real endpoint.
 *
 *   OPENSQUADRON_LLM_PROVIDER=openai-compatible OPENSQUADRON_LLM_BASE_URL=http://127.0.0.1:11434/v1 \
 *   OPENSQUADRON_LLM_MODEL=<model> [OPENSQUADRON_LLM_API_KEY=<key>] node packages/agent/src/llm/live-check.ts
 *
 *   OPENSQUADRON_LLM_PROVIDER=anthropic OPENSQUADRON_LLM_MODEL=<model> OPENSQUADRON_LLM_API_KEY=<key> node ...
 *
 * The key is read from the environment only and is never printed.
 */
import { chooseOption } from "./choose.ts";
import { createLlmProvider } from "./select.ts";
import type { LlmConfig } from "./select.ts";

const env = process.env;
const provider = env.OPENSQUADRON_LLM_PROVIDER;
const model = env.OPENSQUADRON_LLM_MODEL ?? "";
const apiKey = env.OPENSQUADRON_LLM_API_KEY;
let config: LlmConfig;
if (provider === "anthropic") {
  if (!apiKey || !model) throw new Error("anthropic needs OPENSQUADRON_LLM_API_KEY and OPENSQUADRON_LLM_MODEL");
  config = { provider, apiKey, model };
} else if (provider === "openai-compatible") {
  const baseUrl = env.OPENSQUADRON_LLM_BASE_URL;
  if (!baseUrl || !model) throw new Error("openai-compatible needs OPENSQUADRON_LLM_BASE_URL and OPENSQUADRON_LLM_MODEL");
  config = { provider, baseUrl, model, ...(apiKey ? { apiKey } : {}) };
} else {
  throw new Error("set OPENSQUADRON_LLM_PROVIDER to anthropic or openai-compatible");
}
const llm = createLlmProvider(config);
const options = [
  { id: "swap-sol-usdc", summary: "Swap 40 SOL to USDC to bring SOL under its single-asset limit" },
  { id: "hedge-sol", summary: "Open a SOL short to bring the hedge ratio into its band" },
];
const choice = await chooseOption(llm, { facts: { breach: "singleAsset:SOL" }, options });
console.log("choice:", JSON.stringify(choice));
console.log("write:", await llm.write("briefing", { nav: "1000.00 USD" }));
