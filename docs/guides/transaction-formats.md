# Which Solana transactions can I review?

**Checking past activity?** The paired history reader understands legacy, v0 and v1 transactions. It asks both providers for the same signed transaction, checks their responses and passes the account keys and instructions to the activity view. Individual programs can still contain instructions the app cannot explain.

**Preparing a new proposal?** OpenSquadron’s [Squads transaction builder](../../packages/squads/src/write/wire.ts) uses v0 and enforces the 1,232-byte limit, including signatures. Solana’s [larger transaction format](https://solana.com/upgrades/larger-transaction-sizes) allows up to 4,096 bytes for v1. That extra space only applies to a transaction built and signed in that format. This reader update leaves the wallet and site request limits in place.

## What if a transaction is missing?

1. Verify the network and signature. Look up the same signature on your chosen explorer.
2. In **Settings**, test both providers. A successful account test checks basic connectivity. A provider can still lack old records or support for [retrieving a particular transaction version](https://solana.com/developers/docs/rpc/http/gettransaction).
3. If the record is unavailable, try again with two independent providers that support the version and retain that history. Check the proposal’s on-chain status before deciding whether another action is needed. Missing history alone cannot tell you whether a payment failed.

## What the paired reader checks

For v1, the [reader](../../packages/solana/src/history.ts) compares the signature and instruction data along with the header, blockhash, resource limits and priority fee. Solana represents the [v1 priority fee](https://solana.com/developers/docs/rpc/json-structures) as a total in lamports. The comparison keeps its full integer precision. It rejects malformed fields, unexpected lookups and version mismatches. The [history tests](../../packages/solana/test/history-v1.test.ts) include two providers repeating the same invalid data.

A matching history entry is evidence about a past transaction. It grants no signing permission.
