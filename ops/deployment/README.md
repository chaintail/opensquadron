# Verify a release and its fallback

`node --test ops/deployment/*.test.ts` exercises a good release, an interrupted rollout, a rollback and the failure paths offline on Node 24. The tool only reads local Git, files and supplied observations. It cannot deploy, switch images, contact Docker or establish that a public site is running a revision by itself.

## Record the build

Run from the clean working checkout containing this tool, with output files outside the checkout. The operator supplies the expected full Git commit, exact local image IDs (`sha256:` plus 64 lowercase hex characters), API health version and SQLite schema. Example field names for `build.json` follow.

```json
{
  "commit": "<full 40-digit commit>",
  "web": "<web image ID>",
  "server": "<server image ID>",
  "apiVersion": "0.1.0",
  "databaseSchema": 1
}
```

```sh
node ops/deployment/release.ts record build.json "$EXTRACTED_WEB_ROOT" > candidate.json
```

Use the final web image's extracted `/srv` as the artifact directory. The recorder binds the clean checkout's Git tree to the declared build. It hashes the exact index, startup script, main module, every initial stylesheet and each module preload. Keep the build system's matching provenance and test receipts. Image IDs are supplied observations. The tool neither proves how those images were built nor checks every lazy-loaded asset. A tag, an API version or a short Git SHA is insufficient.

The `style`, `style2` and later stylesheet entries and the `preload1`, `preload2` and later module entries follow document order. Use the same release and uptime tools at every stage. A single-sheet manifest remains valid for a single-sheet build without preloads. Re-record both manifests from their original artifacts if earlier tools omitted startup files. A missing or additional file must block certification.

## Pin the proposed change

Retain the last verified manifest and both previous images before any change. Create `change.json` with these fields. Objects are nested JSON, never file paths.

| Field | Source |
| --- | --- |
| `schema` | `"change/1"` |
| `candidate`, `previous` | New and last verified manifests |
| `targets` | Exact target object used by `ops/uptime/check.ts` |
| `recipientSha256` | Independently trusted backup certificate fingerprint |

Omit `targets.apiVersion` for a version transition. The manifests pin each stage's version. Review the complete change and pin the SHA-256 of the exact file bytes independently of the inventory, for example in the approved release record.

## Verify observed state

Create a new `inventory.json` for each stage from one trusted observation window. Use numeric Unix milliseconds. Include only the fields below. Never capture raw service environment or complete container inspection output.

| Field | Observation |
| --- | --- |
| `schema` | `"inventory/1"` |
| `since`, `observedAt` | Start of this stage and time the inventory was captured |
| `active` | Object with `web` and `server` running image IDs, or `null` for a stopped service during rollback selection |
| `available` | Array of full image IDs actually retained and usable locally |
| `databaseSchema` | Observed SQLite user version |
| `backup`, `verified` | Matching successful `ops/backups` backup and verify or restore receipts |
| `uptime` | Fresh `ops/uptime` report for the declared targets |

```sh
node ops/deployment/release.ts assess change.json "$APPROVED_SHA256" inventory.json preflight
```

Every stage emits one JSON result and exits nonzero on failure. The stage must have started within 30 minutes. Inventory and uptime must be at most five minutes old. The matching backup and recovery evidence must be at most 24 hours old.

1. `preflight` confirms the candidate checkout, both Git trees, both available image pairs and the previous service. Stop on any failure. Resolve missing provenance, storage or health evidence before proceeding.
2. After a separately authorized rollout, repeat with `postflight`. Require the candidate pair, fresh successful uptime, matching served assets and API version, and the retained fallback. Record the result alongside the exact change digest.
3. If a rollout fails, `rollback` identifies the previous pair while the service may be unhealthy or partly stopped. Unknown running images, missing fallback images or a changed database schema stop the rehearsal. It never executes the switch or certifies availability.
4. After a separately authorized fallback, use `recovered` with fresh observations. Both old IDs and the previous assets must match. Keep the incident open until this succeeds.

The existing application deploy scripts rebuild mutable local tags and can change persistent state. They are not digest-pinned rollback commands. Review the service-specific deployment procedure and preserve the old volumes. An application fallback does not authorize a database restore.
