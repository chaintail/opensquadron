# Model providers: live check

Run on 2026-12-04 with `live-check.ts`. Every model received the same decision once (`decision.ts`: the
SOL hedge-band breach, 71.4% against a 50% limit, with three options) and was asked for at most 300 output
tokens. Keys came from environment variables only.

| Provider | Model | Option chosen | Reason parsed | Latency | Tokens in | Tokens out |
| --- | --- | --- | --- | --- | --- | --- |
| openai | gpt-6-luna | close-sol-short-35 | yes | 2856 ms | 226 | 91 |
| openai | gpt-6.1-terra | close-sol-short-35 | yes | 3071 ms | 226 | 82 |
| openrouter | z-ai/glm-5.3-flash | close-sol-short-50 | yes | 1360 ms | 235 | 100 |
| openrouter | qwen/qwen3.5-flash-02-23 | an id that was not offered | yes | 1719 ms | 259 | 300 |
| openrouter | deepseek/deepseek-v4-pro | none: the 300 tokens went to reasoning, no text came back | no | 2449 ms | 309 | 300 |
| openrouter | moonshotai/kimi-k3 | close-sol-short-35 | yes | 882 ms | 316 | 124 |
| deepseek | deepseek-chat | close-sol-short-35 | yes | 918 ms | 231 | 65 |
| codex-cli | the program's default | close-sol-short-35 | yes | 7326 ms | not reported | not reported |

Seven HTTP requests and one Codex run. The agent treats the two rows without a usable option exactly as
designed: an id that was not offered, or no text, is ignored and rule order applies.

## Reading the table

- The models are those of the agent observatory comparison (its harness profiles and price table). The
  Anthropic provider was not run: no Anthropic key is kept on this machine.
- The same request shape worked against OpenAI (`max_completion_tokens`, no temperature), OpenRouter
  (`vendor/model` names, `reasoning` request field) and DeepSeek (`max_tokens`, `temperature: 0`).
- A model that reasons before it answers can use the whole 300-token limit for the reasoning. For those, raise
  the limit or ask for less reasoning through the provider's `body` setting.
- Cost: about 2,000 tokens in and 1,100 out over the seven requests, at list prices below 2 US cents in total.

## Codex command line

Select it with `OPENSQUADRON_LLM_PROVIDER=codex-cli` (optional `OPENSQUADRON_LLM_MODEL`,
`OPENSQUADRON_CODEX_COMMAND`, `OPENSQUADRON_LLM_TIMEOUT_MS`) or `createLlmProvider({ provider: "codex-cli" })`.
The `codex` program must already be signed in on the machine that runs the agent. It runs
`codex exec --sandbox read-only --config approval_policy="never" --ignore-user-config --ignore-rules --ephemeral`
in an empty temporary directory with the prompt on standard input and an environment of `PATH`, `HOME`,
`CODEX_HOME`, `LANG` and `TMPDIR` only. It stops at the timeout (120 s by default).

## Running it again

```
(set -a; . ~/.secrets/openai.env; . ~/.secrets/openrouter.env; . ~/.secrets/deepseek.env; set +a; \
  node packages/agent/src/llm/live-check.ts)
node packages/agent/src/llm/live-check.ts codex
```
