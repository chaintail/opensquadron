# Unsigned Jupiter V2 samples

These are unmodified public GET responses from [Swap V2 Build](https://developers.jup.ag/docs/swap/build). They use the local Send bank's synthetic vault as taker. No wallet or transaction was submitted. Existing V1 gate receipts under tools/gates/s1 remain unchanged and continue to exercise the two older on-chain instruction versions.

All seven requests specified slippageBps 50, maxAccounts 48, transactionVersion 0 and wrapAndUnwrapSol true. The USDC input is 2000000 atoms and the native SOL input is 10000000 lamports.

| Sample | Captured route | Expected behavior |
| --- | --- | --- |
| direct-1dex | USDC → SOL over 1DEX | Direct |
| direct-1dex-reverse | SOL → USDC over 1DEX | Wrap and close |
| direct-byreal | USDC → SOL over Byreal | Direct |
| routed | USDC → SOL over Raydium CLMM | Direct |
| routed-reverse | SOL → USDC over Raydium CLMM | Wrap and close |
| all | USDC → USDT → SOL over Byreal and Raydium CLMM | Shared accounts |
| reverse-all | SOL → USDC split between two venues | Require a new, independently checked direct build |

## Verification

From the repo root run `node --test --test-concurrency=1 packages/swap/test/*.test.ts` and `npm run typecheck -w @opensquadron/swap`. The tests replay these files locally. Capture times and blockhashes have expired. Browser fixtures set a test clock and independently supply paired RPC data.

[Metis migration](https://developers.jup.ag/docs/swap/migration/metis-to-build) replaces the separate quote and swap-instructions requests with one build. The client pins the public API origin and spaces anonymous starts by at least two seconds. The G-S1 receipt still proves the DEX allowlist. Its original URL is historical evidence.

A parsed build carries table addresses only. Resolve and validate their contents with paired RPC reads before signing. Use the local blockhash and simulation. Treat full hop shares and a matched program, pool, account list, signer flags, amounts, order, native-SOL setup and close as mandatory. For concentrated liquidity, verify [pool data](https://github.com/raydium-io/raydium-clmm/blob/master/programs/amm/src/states/pool.rs) and [tick arrays](https://github.com/raydium-io/raydium-clmm/blob/master/programs/amm/src/states/tick_array.rs) against independently supplied account state. The API's rounded-up output threshold can exceed the on-chain floor by one atom. Display the protected floor.

A new pool layout, fee recipient, unsupported path or incomplete proof must remain unavailable until verified. These fixtures establish parsing and transaction construction. They do not demonstrate a live fill.
