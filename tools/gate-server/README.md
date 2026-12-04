# Device transaction gate server

This standalone Node 24 tool builds the payloads used by G-A1 and G-I0 with
`@sqds/multisig` 2.1.4 and web3.js 1.x directly. It imports no application builders.
It is a device compatibility instrument. Production clients build locally and
compare signing accounts from two independent RPC endpoints under AGENTS.md.

The tool never submits a transaction, moves funds, or requests a member key.
Create transactions receive a signature from a newly generated, expendable
anti-front-running create key. That key is discarded after the response; the
wallet payer remains unsigned. There is no key store or request logging.

## Start and stop

Run `npm ci` at the repository root first. Resolve the worktree's port with
`port-for <declared-purpose>` when `.world/ports.yml` exists. This repository has
no declaration yet; select a free backend port in the host's 38xxx band and set
`PORT` explicitly. The process defaults to `127.0.0.1`; set `HOST` when a device
needs to reach it through an approved gate host.

```sh
PORT="$GATE_PORT" node tools/gate-server/server.mjs
curl --fail "http://127.0.0.1:$GATE_PORT/health"
```

SIGINT or SIGTERM closes the listener and active connections. Bind failures stop
the process. The verification command closes its listener even when a check fails.
This task provisions no public host and uses no shared device or VM lease.

## HTTP interface

`POST /v1/transactions` accepts JSON. Every successful response is
`{ "transactions": [...] }`; each entry contains `txB64` (full wire bytes),
`format`, `kind`, `byteLength`, `feePayer`, `requiredSigners`, `multisig`,
`lastValidBlockHeight`, and the lookup table addresses needed to resolve it.
Create responses also include `createKey`; proposal responses include
`transactionIndex`. The wallet must preserve existing signatures when signing.

Every offline request supplies `payer`, `blockhash`, `lastValidBlockHeight`, and
one of these `kind` values:

| Kind | Additional input | Result |
| --- | --- | --- |
| `approve` | `multisig`, decimal-string `transactionIndex`, optional `memo` | One unsigned legacy approval |
| `execute` | Same addresses and index, `transactionAccountB64` | One unsigned v0 execute using zero tables |
| `execute-with-lookup-table` | Same execute input, `lookupTables` | One unsigned v0 execute using one or more tables |
| `pair` | `transactions`: exactly two non-pair request objects | Two ordered transactions with the common payer, blockhash and block height |
| `create` | `treasury`, `members`, `threshold`, `timeLockSec`, optional `configAuthority`, `rentCollector`, `memo` | One v0 `multisig_create_v2`; a generated create key signs it |

`members` contains `{ "key": "<address>", "permissions": 7 }` records; the mask
bits are Initiate=1, Vote=2 and Execute=4. Missing authorities and rent collector
are null. `lookupTables` contains `{ "key": "<address>", "addresses": [...] }`
records in compilation order. It may include tables for the stored inner message
and tables used only by the outer v0 message. Every referenced inner table must
be present. The requested table variant must actually use a table in the wire
message. The account must have the VaultTransaction discriminator and match the
requested multisig and u64 index. Amounts and indices never pass through numbers.
Payloads larger than 1,232 bytes are rejected.

For an unsigned create with a caller-owned create key, supply its public
`createKey`. For deterministic replay of an already partially signed create,
also supply `createKeySignatureB64`. The server reconstructs the message and
cryptographically verifies that signature before attaching it. It accepts no
private seed or private key. All message fields, including the payer and
blockhash, must match the original signature.

```sh
curl --fail -H 'Content-Type: application/json' \
  --data-binary @gate-request.json \
  "http://127.0.0.1:$GATE_PORT/v1/transactions"
```

An optional `cluster` (`devnet`, `testnet`, or `mainnet-beta`) turns a POST into
a public RPC read: the server fetches a fresh blockhash and, for an execute, the
stored account and its tables; for a create, ProgramConfig supplies the treasury.
`lookupTableKeys` can name extra deployed outer tables. No arbitrary RPC URL,
API credential, or submit route is accepted. HTTP errors are 400 for bad input,
404 for an unknown route, and 502 for a failed public RPC read. Responses are
JSON with `Cache-Control: no-store`; POST bodies are capped at 256 KiB.

For convenient read-only preparation, GET supports the same kinds at
`/v1/transactions/<kind>` and defaults to devnet. Approve and execute use query
parameters `payer`, `multisig`, `transactionIndex`, and optionally `cluster`.
Table keys are comma separated in `lookupTableKeys`. A GET pair builds two
legacy approvals and also requires `secondTransactionIndex`. A GET create
defaults to the payer as the sole member with all permissions, threshold 1 and
time lock 60 seconds; override `members` with a JSON array and use `threshold`,
`timeLockSec`, `configAuthority`, and `rentCollector` as needed.

```sh
curl --fail --get "http://127.0.0.1:$GATE_PORT/v1/transactions/approve" \
  --data-urlencode "payer=$WALLET_ADDRESS" \
  --data-urlencode "multisig=$SQUADRON_ADDRESS" \
  --data-urlencode "transactionIndex=$PROPOSAL_INDEX" \
  --data-urlencode 'cluster=devnet'
```

A constructed transaction proves neither proposal readiness nor successful
execution. Wallet/device acceptance, proposal approval, time lock, blockhash
freshness, fees, and submission remain the responsibility of the consuming gate.
No public RPC or device run was performed by GT-01.

## Checks and acceptance

Run focused builder and read-adapter checks before binding a port:

```sh
node --test tools/gate-server/build.test.mjs tools/gate-server/rpc.test.mjs
PORT="$GATE_PORT" node tools/gate-server/verify.mjs --fixtures
PORT="$GATE_PORT" node tools/gate-server/verify.mjs
```

Use the host's job-summary wrapper for test commands. `verify.mjs` itself prints
one PASS/FAIL line with case counts, SHA-256, duration, receipt path and hash
comparison. `GATE_RECEIPT` sets the receipt path (default
`/tmp/gt-01-evidence/http-verification.json`). It starts a loopback server, invokes
real curl, compares full transaction bytes and always closes the server.

The fixture check covers approval, v0 execution with zero/one/two tables, a pair,
a create partial signature, and invalid HTTP requests. These bytes are independent
of the application packages. Builder tests compare with separately assembled SDK
transactions and validate create-key signatures and wallet signature preservation.
The read-adapter test uses frozen JSON-RPC responses and permits only blockhash
and account reads; it contacts no network.

The acceptance command uses F-03's immutable
`packages/vectors/out/squads/tx.json`. In this checkout, F-03's output is available
read-only in the sibling worktree; run:

```sh
PORT="$GATE_PORT" node tools/gate-server/verify.mjs \
  --vectors ../F-03/packages/vectors/out/squads/tx.json
```

GT-01 passed all six `vectors-v1` cases and the derived pair against vector SHA-256
`d9abcd3fdd32c0ccac7e7a25b20fa08dd2fc8c09edddcee4dcdfb894f07ee5a0`.
The receipt pins that input hash and checks it again after the curl runs.
This includes the ephemeral-signer execute and execution with a program loaded
from a table. F-03's create vector contains public keys and zero signatures:
its caller-supplied create key therefore yields byte-equal unsigned wire bytes.
The focused tests separately verify generated create-key partial signatures and
their preservation when the wallet signs.

After F-03 is integrated, omit `--vectors` to use the repository path. Missing
vectors fail acceptance; fixtures never substitute for them silently. The
verifier maps `vectors-v1` SDK inputs to gate requests and compares `wireHex`
against the HTTP response. It also accepts gate replay records: an array or
`{ "cases": [...] }`, each with `id`, `request` (or `input`), and either
`transactions: [{ "txB64": "..." }]` or `txB64` (also inside `expected`).
Fixture success alone is not a golden-vector pass.
