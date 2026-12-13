/**
 * Child-process entrypoint for `apps/server/src/core/agent-crash.test.ts`.
 *
 * Boots the real `startServer` + `loadConfig` from `core/index.ts` against on-disk SQLite,
 * `AGENT_KEY_SECRET`, `AGENT_KEYS_DIR`, `AGENT_SQUADRONS`, and loopback LiteSVM RPC servers,
 * supplying only offline CoinGecko pricing and a local swap planner so no external SaaS API
 * is contacted during the test.
 */
import { PublicKey } from "@solana/web3.js";
import type { InnerPlan, MarketData } from "@opensquadron/contracts";
import { USDC_MINT, WRAPPED_SOL_MINT } from "@opensquadron/agent";
import type { SwapPlanRequest, TreasurySource } from "@opensquadron/agent";
import { fromRaw } from "@opensquadron/risk";
import { SolanaRpc } from "@opensquadron/solana";
import { createAgentTreasurySource } from "../../agent-host/runner/index.ts";
import { loadConfig, startServer } from "../index.ts";

const SWAP_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOL_POOL = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => (4 * 31 + i * 7) % 256)).toBase58();

const coingecko: MarketData = {
  id: "coingecko",
  async prices(mints) {
    const t = Date.now();
    const map: Record<string, string> = { SOL: "150", [USDC_MINT]: "1" };
    return Object.fromEntries(
      mints.flatMap((m) =>
        map[m]
          ? [[m, { value: map[m]!, source: "coingecko" as const, observedAt: t, sourceAt: t - 5_000, stale: false, endpoint: "/api/v3/simple/price" }]]
          : [],
      ),
    );
  },
  async pools(mint) {
    if (mint !== WRAPPED_SOL_MINT && mint !== "SOL") return [];
    return [{
      pool: SOL_POOL,
      dex: "raydium",
      baseMint: mint,
      quoteMint: USDC_MINT,
      reserveUsd: "40000000",
      volume24hUsd: "1000000",
      source: "coingecko" as const,
      observedAt: Date.now() - 5_000,
    }];
  },
  async history() { return []; },
  async tokenInfo() { return { flags: [] }; },
};

async function swap(r: SwapPlanRequest): Promise<InnerPlan> {
  return {
    vaultIndex: r.env.vaultIndex,
    instructions: [{
      programId: SWAP_PROGRAM,
      keys: [
        { pubkey: r.env.vault, isSigner: true, isWritable: true },
        { pubkey: SOL_POOL, isSigner: false, isWritable: true },
      ],
      dataB64: Buffer.from(`swap:${r.sellAmount}:${r.minBuyAmount}`).toString("base64"),
    }],
    lookupTables: [],
    ephemeralSigners: 0,
    actions: [{
      kind: "swap",
      sell: r.sell,
      buy: r.buy,
      sellAmount: fromRaw(r.sellAmount, r.sell.decimals),
      minBuyAmount: fromRaw(r.minBuyAmount, r.buy.decimals),
      route: "raydium",
    }],
  };
}

if (import.meta.main) {
  const config = loadConfig();
  const secondaryUrl = process.env.READ_RPC_SECONDARY?.trim() || config.rpcUrl;
  const rpc = new SolanaRpc([config.rpcUrl, secondaryUrl], {
    timeoutMs: config.rpcTimeoutMs,
    retries: 0,
    batchSize: 1,
  });
  const baseSource = createAgentTreasurySource(rpc);
  const source: TreasurySource = {
    snapshot: baseSource.snapshot,
    balances: baseSource.balances,
    balancesWithEvidence: baseSource.balancesWithEvidence,
    async positions() { return []; },
    async positionsWithEvidence() { return { positions: [], observedAt: Date.now() }; },
  };
  startServer(config, {
    agent: {
      env: process.env,
      source,
      coingecko,
      swap,
      intervalMs: 600_000,
      minRunIntervalMs: 0,
    },
  }).then((runtime) => {
    console.info("OpenSquadron server listening.");
    const shutdown = () => { void runtime.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }, (error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
