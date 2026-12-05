/**
 * The server process's agent host: the same composition as the agent routes, created once by
 * `createApp` so its background schedule starts with the server and stops with it.
 *
 * Without `AGENT_KEY_SECRET` no host is created and the server starts as before. With it, squadrons
 * that have no agent key or no policy are skipped on every poll, so start-up never depends on them.
 * Construction starts no timers and makes no outbound requests.
 */
import { createLlmProvider, llmConfigFromEnv } from "@opensquadron/agent/server";
import { SolanaRpc } from "@opensquadron/solana";
import { AGENT_KEY_SECRET_ENV, AgentKeyService } from "../agent-host/keys/index.ts";
import {
  createAgentHost,
  createConfiguredPerpsVenues,
  createConfiguredSwapPlanner,
} from "../agent-host/runner/index.ts";
import type { AgentHost } from "../agent-host/runner/index.ts";
import { createConfiguredCoinGecko } from "../routes/market/coingecko.ts";
import type { CoreServices } from "./app.ts";

export function createServerAgentHost(core: CoreServices, env: NodeJS.ProcessEnv): AgentHost | undefined {
  if (!env[AGENT_KEY_SECRET_ENV]?.trim()) return undefined;
  const secondary = env.READ_RPC_SECONDARY?.trim()
    || (new URL(core.config.rpcUrl).hostname === "api.mainnet-beta.solana.com"
      ? "https://solana-rpc.publicnode.com"
      : "https://api.mainnet-beta.solana.com");
  const rpc = new SolanaRpc([core.config.rpcUrl, secondary], {
    timeoutMs: core.config.rpcTimeoutMs,
    retries: 0,
    batchSize: 1,
  });
  const coingecko = createConfiguredCoinGecko(core, env);
  const swap = createConfiguredSwapPlanner(env);
  return createAgentHost(core, {
    rpc,
    keys: AgentKeyService.fromEnv(env),
    ...(coingecko ? { coingecko } : {}),
    ...(swap ? { swap } : {}),
    venues: createConfiguredPerpsVenues(),
    llm: createLlmProvider(llmConfigFromEnv(env)),
  });
}
