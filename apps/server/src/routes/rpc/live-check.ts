/**
 * Live check for the RPC proxy providers. Not part of the test run.
 *
 *   HELIUS_RPC_URL=... ORBITFLARE_RPC_URL=... node apps/server/src/routes/rpc/live-check.ts
 *
 * Asks each configured provider for getSlot, then confirms requestAirdrop is refused by the
 * proxy's allow-list without contacting anyone. Prints provider names and slots, never URLs.
 */
import { isAllowedMethod, providersFromEnv } from "./index.ts";

const providers = providersFromEnv(process.env, process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com")
  .filter((p) => p.name !== "public" || process.env.RPC_URL);
if (!providers.some((p) => p.name !== "public")) {
  console.error("Set HELIUS_RPC_URL and/or ORBITFLARE_RPC_URL.");
  process.exit(2);
}
let failed = false;
for (const provider of providers) {
  try {
    const res = await fetch(provider.url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json() as { result?: number };
    if (!res.ok || typeof body.result !== "number") throw new Error(`status ${res.status}`);
    console.log(`${provider.name}: getSlot ${body.result}`);
  } catch (error) {
    failed = true;
    console.error(`${provider.name}: failed (${(error as Error).message})`);
  }
}
if (isAllowedMethod("requestAirdrop")) { failed = true; console.error("requestAirdrop is allowed"); }
else console.log("requestAirdrop: refused by the allow-list");
process.exit(failed ? 1 : 0);
