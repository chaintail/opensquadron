# Verify a release and its fallback

`node --test ops/deployment/*.test.ts` exercises release, rollback and isolation checks offline on Node 24 without Docker. The `release.ts` assessor only reads local Git, files and supplied observations. The separate, opt-in [local rehearsal](#local-rehearsal) starts disposable images on an isolated Linux test host.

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

## Select a recorded image in the deployment scripts

See the [server](../../apps/server/ops/README.md#use-a-recorded-server-image)
and [web](../../apps/web/ops/README.md#use-a-recorded-web-image) procedures.
Without `--release` the scripts still build from the checkout. The release path
uses Node 24 and the same assessor as this guide. Each script selects its own
local image from the digest-verified change plan. Neither service drives the other.

For a candidate, preview **both** services against the same fresh observations
before a separately authorized switch. Keep the trusted digest, files and checkout
fixed throughout. Run only one operator action at a time.

```sh
apps/server/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" inventory.json preflight
apps/web/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" inventory.json preflight
```

Only `--apply` switches a service. The scripts re-evaluate the plan and inventory
each time, check that the target still matches its observed state, and verify
the selected and fallback images locally by full ID. Keep the release window
short enough for both invocations to pass freshness checks. If the window ends
with a partial rollout, stop and reassess the actual pair. Never refresh a
timestamp by hand or repeat a checkout build as a fallback.

The scripts pass a direct image ID through a Compose override, disable build
and pull, and create a stopped replacement. They check the daemon's image
identity before starting the exact new container and after health checks.
A failed switch can interrupt service or leave a stopped container. The server
also runs its normal state migration with the selected image. Preserve both
volumes and the verified backup.

For an independently approved fallback, use `rollback` with a new inventory
describing the current partial or stopped pair. Use the original change
digest. No step automatically rolls back a service or restores data. Always
complete `postflight` or `recovered` with fresh observations of **both** services.
Local tests use isolated fake commands. Real Compose support, images, state
and external availability require separate operator verification.

## Local rehearsal

Run `rehearsal.ts` only in a trusted, non-production Linux test environment. It launches the actual API and serves two existing client builds through a small Node static server and health proxy. All HTTP travels over Unix sockets in a new private directory. There is no public listener, login, wallet, real RPC, messaging or live state. This checks application rollback. Caddy, TLS, external routing, physical hosts, injected secrets and the operator’s production images still need separate validation.

### Prepare the two releases

Use a non-root account with Docker access on an isolated test machine, Node 24, system Git, Python 3 and OpenSSL. The local Docker CLI and daemon socket must be available at `/usr/bin/docker` and `/var/run/docker.sock`. The test uses an already approved, local Linux Node 24 image with no declared volumes. Docker is told never to pull. Only use trusted Git commits, builds, dependencies and images.

For each commit retain its verified Vite build in `www/` and the corresponding `SHA256SUMS` one level above. Use `(cd www && find . -type f -print0 | sort -z | xargs -0 sha256sum > ../SHA256SUMS)` at build time. A manifest pins the files. The separate build receipt must connect those files to the stated commit. The server uses a private detached export of that commit. Both revisions must have the same dependency lock for this drill.

Prepare a local file outside the checkout with absolute, canonical paths and independent digests. `modules` must be a trusted existing npm workspace installation with its `.package-lock.json`. Only public packages reachable from the server’s required dependency and peer graph are copied. The drill compares installed and committed versions, registry locations and integrity metadata. It cannot authenticate changes made to an installed package after installation.

```json
{
  "schema": "local-rehearsal/1",
  "runtime": "sha256:<approved local Node image ID>",
  "modules": "/test/workspace/node_modules",
  "previous": {
    "commit": "<previous full Git SHA>",
    "directory": "/test/previous",
    "manifest": "<previous SHA256SUMS file digest>",
    "apiVersion": "0.1.0"
  },
  "candidate": {
    "commit": "<candidate full Git SHA>",
    "directory": "/test/candidate",
    "manifest": "<candidate SHA256SUMS file digest>",
    "apiVersion": "0.1.0"
  }
}
```

Review the input file before pinning its exact SHA-256. Retain the single JSON result outside the checkout.

```sh
node ops/deployment/rehearsal.ts run inputs.json "$APPROVED_INPUT_SHA256" > rehearsal.json
```

### Read the evidence

1. The tool makes a shared library layer and four application layers by copying the checked files into stopped containers. Each launch uses a full image ID, a read-only root, no network and only fresh, private socket or state directories. This prevents stale tags, port conflicts and accidental use of a real volume.
2. The previous pair must pass the release assessment, file-by-file HTTP checks and both health paths. The API creates the SQLite store. A harmless row is added. A one-use local certificate protects a real backup, which is restored into another scratch directory and checked. Neither key nor archive is retained.
3. The candidate web client starts against the previous API. Even if both return healthy responses, the mixed pair must fail. Only a complete candidate with the expected API version and every served asset can pass postflight. A second record is added after backup. Three separate copies of the observed inventory must reject an unsupported schema, an unknown image and a missing fallback image.
4. The candidate API is stopped deliberately. The web health check must still work while both API paths fail. Rollback selects the prior pair without claiming recovery. Success requires both original image IDs, another complete asset and uptime check and both records in the same database file. Restoring the earlier snapshot over the current store would lose the second row.

### Cleanup

An ordinary exit, error or handled signal removes only this run’s labelled containers, images and private scratch files. The base image is retained. Confirm `ok` and `cleanup.removed` in the result. A forced interruption or an unavailable daemon can leave resources behind. Retain the `Local scratch` path printed on stderr. Once the original process has stopped, use the same account and this exact path.

```sh
node ops/deployment/rehearsal.ts cleanup "$LOCAL_SCRATCH_PATH"
```

The private `owned.json` journal records generated names by index and the IDs returned by Docker. Cleanup requires the matching per-run labels and recorded IDs. If verification fails, stop and reconcile that journal. Do not prune the Docker host or remove another run’s resources.
