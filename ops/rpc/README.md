# Check RPC reachability and agreement

Use Node 24 from the repository root. `node --test ops/rpc/*.test.ts` uses only injected responses. It also compares the allowed methods, cluster hashes and tolerances to the application sources. No wallet, signing, transactions, subscriptions or load generation are involved.

Create a private 0600 JSON file outside the repository for **one** approved pair. The following names are reserved examples.

```json
{
  "network": "mainnet-beta",
  "primary": "https://app.example.invalid/v1/rpc",
  "secondary": "https://rpc.other.invalid/"
}
```

Use `mainnet-beta` or `devnet` explicitly. Both URLs must be valid under the same domain-separation rule used for signing reads. Confirm separately that the proxy and provider actually use independent upstreams. Two hostnames alone cannot prove ownership. Keep provider credentials out of arguments, receipt logs and source control.

```sh
node ops/rpc/check.ts --probe private.json >> observations.jsonl
node ops/rpc/summary.ts observations.jsonl
```

Only `--probe` initiates network access. Each invocation makes at most four sequential JSON-RPC reads per provider in parallel across the pair, with a shared 12 second deadline and 64 KiB response limit. Redirects, challenges and rate limits fail closed. The checks require the requested genesis hash, `getHealth` equal to `ok`, a finalized slot and its recent block time. A head older than 150 seconds or more than 30 seconds ahead of the observer fails. Check the observer's clock before diagnosing a time mismatch. Pair tolerance is 150 slots and 150 seconds.

Exit 0 indicates success, 1 a failed observation or unhealthy window, and 2 invalid configuration or evidence. Each report identifies primary and secondary without logging URLs, query strings or provider messages. The profile fingerprint uses network and ordered origins only. Begin a new file after changing a path, account or provider configuration. Keep a separate file per pair.

The offline summary accepts up to 4096 chronological JSON lines or 4 MiB. It counts failures, timeouts, throttles, frozen slots over at least a minute and slot regressions. Successful p50 and p95 times cover each provider's full read sequence. Short windows cannot establish sustained capacity or uptime. Record the sample count, duration and missing runs before interpreting a percentile.

For a wrong cluster or disagreement, hold the release and check configuration and routing without weakening the signing pair. For repeated throttles compare the two sides, review the approved provider quota and expected client usage, then collect a fresh window. There is no automatic failover, retry loop, notification delivery or capacity purchase.

## Measure desktop RPC demand offline

Run from the repository root with installed workspace dependencies, Node 24 and Playwright Chromium. Reserve loopback `127.0.0.1:5817`. Use a local release directory containing `www/index.html`, its assets and a sibling `SHA256SUMS`. Supply the independently recorded SHA-256 of that manifest and a new output directory outside the release.

```sh
node ops/rpc/capacity.ts "$RELEASE" "$MANIFEST_SHA256" "$NEW_OUTPUT"
```

The runner verifies every file before and after the run. It rejects links, missing files, unlisted files and digest changes. It runs one browser at a time, mounts the real API middleware, RPC and supporting market and agent routes with an in-memory database, and writes private aggregate JSON files plus `summary.json`. No production server, user account, wallet, signing or funded transaction is involved. Do not substitute a live host. Chromium blocks service workers and external traffic. Both upstreams, the independent ten-key endpoint and market prices are local test responses.

### Large Activity histories

For the separate elapsed-time profile, reserve the same port and choose a fresh directory. Allow several minutes for the real retry timer and a deliberately slow scan.

```sh
node ops/rpc/capacity.ts "$RELEASE" "$MANIFEST_SHA256" "$NEW_OUTPUT" archive
```

Open Activity directly as a signed-out visitor. Each case uses a fresh browser and public window. Neither the browser nor the server clock is advanced. The profile checks that the primary can fit the group plus 49 intact proposal and transaction pairs into a read. It still limits the independent endpoint to ten keys per request.

- With 3,201 proposals the first page and complete verified read must fit within 120 public requests in one minute.
- With 3,701 proposals the first window must reach the public limit. Exports and rent checks stay paused through the wait. On automatic retry the old error must give way to current progress. The test checks complete coverage on both sources from scratch and one refresh of group information before enabling actions.
- With 1,001 proposals the user stops with Enter and regains keyboard focus. The next attempt delays each primary multiple-account request by two seconds. A complete scan over a minute old must explain why exports and rent are unavailable and allow browsing. Only a new user refresh with the delays removed may enable both exports.

In this profile `ms` is elapsed time since the case started. Read the timestamps as cumulative and the request counts as separate phases. `retrySeconds` records the server's requested delay. These cases measure the pinned build and local fixtures. The exact point of refusal depends on other traffic and how much of the public window remains.

### Activity proposal ranges

Reserve loopback `127.0.0.1:5819` for this independent profile. Use a fresh output directory. Allow several minutes for actual expiry and server backoff.

```sh
node ops/rpc/capacity.ts "$RELEASE" "$MANIFEST_SHA256" "$NEW_OUTPUT" range
```

Each signed-out visitor opens Activity on the same size treasury of 3,701 proposal numbers with a new browser and public window. Check one number, ten with a simulated closed account, the missing number alone and exactly 500. Every requested number precedes the first page. The script checks the exact proposal and payload sets requested from each provider, retained records and gaps, CSV and JSON data in order, and default exclusion of local names and search text. A gap cannot establish what the closed account contained. Full exports and rent checks must remain unavailable.

Another visit stops a read with the second provider delayed, releases that response, detects a disagreement, then changes the threshold without advancing the highest index. Only a fresh squadron read and another successful range check restore the files. The expiry visit waits for actual elapsed time before checking again. The final control requests full history at 3,701 with the same public limit as the archive profile.

In the range rows of `summary.json`, `ms` measures each action through its browser assertions with a monotonic clock. `elapsedMs` is cumulative and also includes the pause for trailing requests. Each row's `http` counts public RPC and supporting requests. Forwarded primary work appears separately as `upstream` and `denied`, and independent requests as `secondary`. A forwarded RPC also consumes an HTTP call. The full history control uses the cumulative archive timing above. Timings describe this local setup only.

### Standard desktop journey

**What is measured.** A public visitor opens Overview, follows the link to the active inbox, browses history and opens Activity. The SDK fixtures have 8 or 1,001 proposals, including one old approved and one recent active decision. Both export controls require all 6 or 999 executions in order. The larger visit also loads an older page, explicitly requests full history and repeats that action after reloading Activity late in the same public window. The test checks that a rejected read pauses exports and that the automatic retry reads every proposal and payload from both endpoints after reset. The baseline supplies a valid empty price history so optional data does not affect the public request counts.

**How to read the counts.** `visit.http` includes the proxy POSTs and all supporting public REST requests. Each RPC POST in this fixture carries a single read. The public middleware allows 120 HTTP requests per 60 seconds by default. The proxy then reserves up to 240 read items per IP in that window, before display caching. Successes and failures count separately at each boundary.

- `accepted` counts RPC calls answered with HTTP 200. `withheld` counts rejected or unavailable RPC calls. Phase files distinguish public and proxy limits, provider-busy responses and unavailable upstreams.
- `upstream` counts successful forwarded reads. `denied` counts individual provider 403 and 429 attempts, including attempts rescued by failover. `shared` is successful client replies minus forwarded successes. A cache hit still costs part of both request budgets.
- `secondary` counts the browser's independent endpoint reads, outside those server budgets. `remaining` is arithmetic headroom in the first public window. `refresh` includes reopening Activity and repeating the full read. `recovery` is a separate window.
- `ms` is controlled server time. `queueMs` is the sum of requested queue waits. Neither measures elapsed user latency. Browser timers drive ordinary client retry behavior.

**Returning to Activity.** The `revisit-1001` case starts directly on Activity. On each visit the user asks to read full history. Returns through the inbox after five and 45 seconds must reuse the previous full read when the latest records still agree. The phase files separate requests to reopen the view from requests after the user asks to see all records. The age shown on the later return must reflect the start of the previous full read. A browser reload requires a new full read even within the same minute.

Refresh, an execution at the same latest proposal index, a return after 61 seconds and a changed group threshold each require fresh evidence from both endpoints. The threshold test keeps all proposal bytes unchanged. The fixture pauses a read of transaction 500 outside the recent records. Both exports must stay disabled during the pause. This group has no rent collector, so the test checks that the rent status is withheld during verification and returns afterwards. After the changed proposal passes verification the page must show 1,000 executions in order.

**Interrupted and delayed checks.** The `stop-1001` case pauses a secondary transaction response and checks the numeric progress bar. It activates Stop checking by keyboard and verifies that focus returns to Read full history. The first page stays available. A late reply cannot enable exports. The user starts a new check to restore the complete ledger.

The `restart-1001` case leaves Activity open for 61 seconds before the first full read. It requires one click to refresh the group and open verified history. A separate refresh encounters sustained `-32016` errors on the independent transaction reads. The UI must label the previous rows and pause exports and rent. The user waits another 61 seconds, then retries with one click. Finally the user leaves Activity for the inbox while a secondary reply is pending. The fixture changes the latest status before releasing that reply. Returning to Activity must show the updated execution and require a fresh full read before enabling exports.

**Optional historical prices.** `keyless-8` exercises the real market route without a configured history source. A typed `PROVIDER_NOT_CONFIGURED` response must cost only one request during a 12-second observation. `temporary-8` injects a plain 503 once. `delayed-8` injects a 429 with a two-second `Retry-After` once. Both require recovery on the second request and six rows priced at the historical $125 per SOL. A missing price must be labeled unavailable. The current $100 quote cannot substitute. The server measures `historyRetryMs` between attempts using elapsed time, independent of the controlled rate-limit clock. These checks require six ordered executions and enabled exports even when price history is unavailable.

**Failure and control cases.** Check provider 403, sustained 429, alternate-provider recovery, disagreement and a denied optional proposal index. A lagging secondary returns Solana error `-32016` for reads that specify a minimum slot. Activity must withhold the rows and export controls until the second leg catches up. In the Overview recovery cases the fixture balance changes from 0.5 to 0.75 SOL and the UI must show the new value. The direct HTTP control checks display sharing, cache expiry and fresh independent reads. It also injects two temporary 429s and seeds exactly 239 reads in a fresh isolated reservation window. One more read succeeds, the following cached request fails before sharing, and a new read succeeds after reset. Those control requests do not count toward a desktop visit.

A passing study can include a deliberate denial on the repeated full read. Review the first visit, repeated request, recovery and each provider count separately. A successful run proves behavior for this pinned browser build, server source and scripted input. It cannot establish live reachability, latency, sustained provider capacity or a safe number of concurrent users.
