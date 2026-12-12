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
