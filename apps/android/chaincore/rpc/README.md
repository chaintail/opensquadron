# Chaincore RPC

A blocking Kotlin/JVM client for account reads, program-account queries, recent
blockhashes, simulation, signature status and address lookup tables. It uses
Android-compatible `HttpURLConnection` and the JSON dependency already supplied
by chaincore. Run it on an I/O dispatcher. Wallet submission remains with MWA.

`Base58` validates 32-byte addresses and 64-byte signatures. `Pda` derives an
address and bump locally with SHA-256 and checks compressed Edwards coordinates
using public-value `BigInteger` arithmetic. It does not implement signing or
store keys. The JVM vector test consumes every case of
`packages/vectors/out/squads/pda.json` through the shared `VectorLoader`.

## Signing reads

```kotlin
val rpc = SolanaRpc(publicEndpoint, independentEndpoint)
val result = rpc.readVerified(signingAddresses, minContextSlot = observedSlot)
// Decode result["accounts"] on this device; keep result["read"] as evidence.
// Catch VerificationMismatchException only to present the signing Stop.
```

Both endpoints are pinned for the entire call; neither can fail over. The client
holds no account cache, rejects redirects, requires HTTPS and confirmed/finalized
commitment, and compares data, existence, owner, lamports and executable state.
Missing accounts retain their request position. A mismatch raises
`VerificationMismatchException` with verification evidence and no account payload.
An unavailable provider, malformed response, stale context or slot gap above 150
also stops the call. A caller must start a new verification attempt to refresh
state; no acknowledgement converts a mismatch to a successful read.

A verified batch contains 1 to 100 addresses in one request per endpoint. Include
the Multisig, Proposal, VaultTransaction and all named lookup-table accounts in
that batch before decoding. Ordinary `getAccounts` chunks larger read-path lists
at 100 and preserves order; those chunks are separate snapshots. Status requests
chunk at 256. `getLookupTable` always uses two-endpoint verification;
`LookupTables.decode` accepts a table already included in a verified batch.

Provider names are grouped conservatively by their final two DNS labels.
Subdomains, ports, paths and trailing dots do not establish independence. This
can reject legitimate pairs under multi-part public suffixes, including `co.uk`;
use endpoints under separate DNS suffix groups. DNS separation cannot prove that
unrelated proxies have different upstream operators: configure known independent
providers. Direct IP endpoints are rejected. The HTTP transport allows loopback
for HTTP tests, but `SolanaRpc` accepts only HTTPS DNS endpoints.

`VerifiedRead.accounts[].dataHash` follows the frozen contract annotation:
SHA-256 of account data; absence hashes the empty byte string. Existence is
compared separately, so a missing account never matches an existing empty account.
The current TypeScript client uses tagged hashes instead; the contract owner must
settle that difference before cross-platform receipt comparison. Evidence retains
the configured endpoint URLs as required by the contract. Treat URLs with query
credentials as private.

## Contract boundary

F-02b has not supplied generated Kotlin models on this branch. Methods return
`JsonObject` / `JsonArray` in the frozen contract shapes instead of defining local
copies. Account lamports and lookup-table deactivation slots are exact decimal
strings. Slots, heights and compute counts are validated nonnegative safe
integers; no amount passes through floating point. Simulation errors and status
errors are compact JSON strings or null, as declared by the contracts.

Inputs for program-account filters use the contract's `bytesB58`; the client maps
that field to RPC `bytes`. Simulation requires both `sigVerify` and
`replaceRecentBlockhash` explicitly. Setting both to true is rejected. The RPC
layer reports simulation results without assigning a UI verdict or asserting a
keeper fill. Simulation success does not prove gameplay or real-chain execution.

## Verification and first CI commands

No Gradle, compiler, JVM test or live RPC ran on this host. No npm workspace was
changed, so npm installation and npm checks do not apply. Offline inspection:

```bash
scripts/guards/run-job apps/android/chaincore/rpc/evidence/source-preflight -- python3 apps/android/chaincore/rpc/verify-source.py
scripts/guards/run-job apps/android/chaincore/rpc/evidence/shared-preflight -- python3 apps/android/chaincore/testsupport/verify-scaffold.py --report apps/android/chaincore/rpc/evidence/shared-inputs.json
```

On the CI box with Temurin 17 and Gradle 8.12.1, from the repository root:

```bash
scripts/guards/run-job apps/android/chaincore/build/receipts/a02-tests -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore --init-script "$PWD/apps/android/chaincore/rpc/ci.init.gradle.kts" test --tests 'opensquadron.chaincore.rpc.*'
scripts/guards/run-job apps/android/chaincore/build/receipts/a02-check -- gradle --no-daemon --console=plain --project-dir apps/android/chaincore --init-script "$PWD/apps/android/chaincore/rpc/ci.init.gradle.kts" check
```

The init script supplies MockWebServer 4.12.0 to tests without editing shared
build files. Tests bind disposable loopback ports through MockWebServer's default
port allocation and shut down both servers after each test. They never contact
chain endpoints or send a transaction. Do not interpret source inspection as JVM
acceptance; G-K1 needs green CI, followed by the planned signing-path review.

## Change requests

- A-00: add `testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")`
  to `apps/android/chaincore/build.gradle.kts`, or add the init-script argument
  above to `.github/workflows/chaincore.yml`. The current unmodified workflow lacks
  the test dependency and cannot compile `RpcTest`. Remove the init-script
  workaround after the dependency is declared by its owner.
- F-02b: supply generated Kotlin contract models; use them at call sites or add
  generated serializers at this JSON boundary. No frozen contract was redefined.
- Contracts / SOL-01: settle `dataHash` semantics. The frozen schema annotation
  says SHA-256 of account data; SOL-01 uses an existence tag. This module follows
  the frozen schema and does not change either shared file.

## Primary references

Written in this task; no code copied from another project.

- [Solana account reads](https://solana.com/developers/docs/rpc/http/getmultipleaccounts)
  specify base64 data and request-order results.
- [Solana simulation](https://solana.com/developers/docs/rpc/http/simulatetransaction)
  defines the flags and account-return configuration.
- [Solana web3.js PDA definition](https://github.com/solana-labs/solana-web3.js/blob/v1.98.4/src/publickey.ts)
  defines the hash marker and bump search;
  [Edwards decompression](https://github.com/paulmillr/noble-curves/blob/1.9.7/src/abstract/edwards.ts)
  documents canonical compressed-coordinate validation.
- [Solana web3.js lookup-table state](https://github.com/solana-labs/solana-web3.js/blob/v1.98.4/src/programs/address-lookup-table/state.ts)
  defines the 56-byte metadata prefix and address entries.
- [Gradle init scripts](https://docs.gradle.org/current/userguide/init_scripts.html)
  support the temporary test-dependency injection.
