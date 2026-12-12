# Recovery drill

Run `node ops/recovery/rehearse.ts` to exercise a simulated restart and partial rollback on Node 24. Each scenario deliberately omits a recovery observation, expects a local attention event, then verifies a complete pair of observations. `node --test ops/recovery/*.test.ts` covers the failure paths. Neither command reads a host, changes a service or delivers a message.

## Before a maintenance window

1. Arrange explicit authorization, a named operator and owner, an independent observer and a recovery channel that works with the host offline. Do not conduct a restart if the observer or recovery channel is unavailable.
2. Preserve both releases and verify an isolated database restore using `ops/backups`. Retain the current volume. Confirm the deployment checks in `ops/deployment`. A rollback drill uses the previous release as the healthy baseline. A restart drill uses the candidate already running.
3. Declare the recovery time limit and the required interval between independent positive checks. Put the following fields in `policy.json`. Pin its exact SHA-256 separately with the approved window.

| Field | Value |
| --- | --- |
| `schema` | `"drill/1"` |
| `action` | `"restart"` or `"rollback"` |
| `change` | Full `change/1` object from `ops/deployment` |
| `volumeSha256` | SHA-256 of the precise persistent volume identifier, without trailing newline |
| `recoveryLimitMs`, `stabilityMs` | Positive integer milliseconds chosen for this drill |

## Collect local evidence

Use a private file with `schema` set to `"observations/1"`. Each sample is a fresh `inventory/1` object as documented in `ops/deployment`. Use the same backup and actual `restore` receipt throughout. Capture `uptime` at or before each inventory time and after the latest service start. Record times as numeric Unix milliseconds from synchronized clocks.

Add a `host` object to each healthy sample. Use the fields below. Collect only these narrow facts through approved read-only access. Do not export an environment dump or database content.

| Field | Required evidence |
| --- | --- |
| `bootSha256`, `volumeSha256` | SHA-256 of boot ID and mounted volume identifier, each without newline |
| `webStartedAt`, `serverStartedAt` | Actual service start times |
| `webRestart`, `serverRestart` | Both `"unless-stopped"` as declared in Compose |
| `loopbackOnly` | Both listeners restricted to host loopback |
| `databaseMode`, `stateMode` | Strings `"0600"` and `"0700"` |
| `ownerMatches`, `stateWritable` | Confirmed service ownership and write permission on the state directory |

The last three checks for loopback, ownership and write permission are booleans. Never substitute a guessed value for a missing observation.

```sh
node ops/recovery/review.ts preflight policy.json "$APPROVED_SHA256" observations.json
node ops/recovery/review.ts verify policy.json "$APPROVED_SHA256" observations.json
```

For `preflight` supply only the healthy `before` sample. Stop on a nonzero exit. The tool does not execute the maintenance action. For `verify` retain `before` and add these fields.

- `startedAt` records the start of the separately authorized action, within five minutes of baseline.
- For rollback, `failure` records the interrupted deployment inventory and exact active or stopped services. An unknown image or volume requires investigation before any switch.
- `first` records the first observed healthy service after the action. `stable` uses a later independent observation with unchanged boot and service start times. Validate within five minutes of the latest check.

The output measures time to the first successful observation and separation of the two samples. It cannot establish continuous uptime between them. Exit 1 and `attention` keep the incident open. Inspect routing, logs through approved redaction, storage permissions, mounted volume identity, service restarts and image IDs before retrying. Escalate an unexpected database or volume change. Never initialize a replacement volume to clear a warning. Record the two verified samples and the actual communication outcome separately.
