# Check a running client and API

Run `node --test ops/uptime/*.test.ts` from the repository root with Node 24. The offline cases include a forced outage and recovery. They use injected HTTP responses and send no alerts.

## One authorized observation

Create a private targets file outside the checkout. The only required field is `app`. Use explicit HTTPS origins or HTTP loopback origins. The example uses reserved names.

```json
{
  "app": "https://app.example.invalid",
  "api": "http://127.0.0.1:27461",
  "landing": "https://home.example.invalid",
  "apiVersion": "0.1.0"
}
```

```sh
node ops/uptime/check.ts --probe targets.json --previous previous.json > current.json
```

Without `--probe` nothing is contacted. Omit `--previous` on the first run. Keep a separate last report for each observer and target profile. The command makes up to eight anonymous GETs with one 12 second deadline, bounded responses and no redirects. It writes one JSON record. Exit 0 means the configured checks passed, 1 means an observation failed and 2 means invalid input. Keep the exit status even when the report is redirected.

- Use an independent observer for the public landing, app and same-origin API proxy. Use the host's loopback API as a second vantage point or explicitly select a public API if anonymous access should work there. An Access redirect or login is a failed observation. Never send Access credentials through this command.
- `web` tests Caddy's exact `/healthz` response. `client` hashes the HTML. `boot`, `entry`, `style`, `style2` and subsequent styles, plus `preload1` and subsequent module preloads, each require a separate file and record its SHA-256. The stylesheet and preload sequences follow document order. Up to eight of each are allowed, all under the same origin’s `/assets/` directory. An unexpected path, repeated file or ambiguous tag stops asset reads. Compare the full set against the pinned release manifest with `ops/deployment/release.ts`. The probe checks HTTP responses without executing JavaScript or authorizing transactions.
- `proxy` and optional `api` check `/v1/health`, source agreement, provider errors and the optional version pin. The version string is shared by many builds. Verify the actual build independently. `primary-unchecked` means no membership read has happened yet. `watcher-disabled` means alerts from the server cannot be assumed. Neither note demonstrates RPC availability.
- An `incident` or `ongoing` event names failed components. After a matching recent failure a successful check emits `recovered`. Incomplete or stale history cannot mute a failure. A missing report is a monitoring failure and needs independent detection.

On an incident, compare `web` and `client` first. If only assets fail, inspect the build and cache. If the proxy fails, compare the loopback API before changing routing. If both fail, verify service health and database access. Confirm provider failures separately. Escalate an unexplained digest change before allowing a release. A fresh successful report is required to clear the incident.

No scheduler, delivery channel or automatic remediation is installed. An approved monitor can consume the status and local JSON, alert on missing runs, and test delivery separately.
