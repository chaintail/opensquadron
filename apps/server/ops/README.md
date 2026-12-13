# OpenSquadron server operations

Deployment assets for `@opensquadron/server` (`apps/server`). The server is a
read-path projection and notification host; human signing stays on each device,
which reads and compares accounts from two independent RPC endpoints directly.

## Network and hostnames

Host facts come from `proof/gates/t0.json` and `docs/decisions/owner.json` (`domain`):

- Local bind: `127.0.0.1:27461` (container binds `0.0.0.0:27461` and Docker publishes
  strictly to `127.0.0.1:27461:27461`).
- `api.opensquadron.com` and `sq-api.claude.do` serve `/v1` and its subpaths.
- The [web proxy](../../web/ops/README.md#hosted-connections) serves
  `https://app.opensquadron.com` over the app tunnel. The same origin hosts
  `/mcp`, both OAuth discovery documents and the authorization flow.
  `mcp.opensquadron.com` remains reserved.
- Cloudflare Access protects `app.opensquadron.com`, `api.opensquadron.com` and
  `mcp.opensquadron.com` until launch.
- Cloudflare Tunnel: `00000000-0000-0000-0000-000000000000`
  (`00000000-0000-0000-0000-000000000000.cfargotunnel.com`), managed via
  `/etc/cloudflared/config.yml` (`cloudflared.service`).

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | Multi-stage Node 24 (`node:24-bookworm-slim`) image running TypeScript sources directly as non-root `node` |
| `Dockerfile.dockerignore` | Excludes `.git`, `node_modules`, mobile/web client trees and test files from the Docker context |
| `entrypoint.sh` | Applies `umask 077`, strips blank `VAR=` entries from `server.env` so schema defaults apply, and `exec`s Node |
| `compose.yml` | Single-service Compose definition (`name: opensquadron-server`) with loopback-only publish, read-only rootfs, dropped capabilities and persistent state volume |
| `server.env.example` | Every environment variable read by `@opensquadron/server`, with empty values and one-line explanations |
| `Caddyfile.snippet` | Caddy v2 reverse-proxy snippet serving `api.opensquadron.com` and `sq-api.claude.do` |
| `cloudflared-ingress.example.yml` | Tunnel ingress rules for `api.opensquadron.com` and `sq-api.claude.do` |
| `health.sh` | Checks `127.0.0.1:27461/v1/health` and optional HTTPS hosts (with Cloudflare Access service-token headers); prints one `PASS` or `FAIL` line |
| `deploy.sh` | Preflight (`--check`) and container deploy (`--apply`, supporting `--access-env PATH` and `--doh URL`); migrates state from `ops_opensquadron-state` to `opensquadron-server_opensquadron-state` with file-count and byte verification before starting the new container; never deletes the legacy volume or edits Caddy, cloudflared, DNS, systemd or firewall |
| `ops.test.ts` | Offline verification suite run by `npm -w @opensquadron/server test` |
| `routes.test.ts` | Local Caddy v2 round trip through the app proxy, including OAuth, MCP and API routes |

## Configuration

Create one private environment file outside the repository:

```sh
install -d -m 0700 /home/claude/.config/opensquadron
install -m 0600 apps/server/ops/server.env.example /home/claude/.config/opensquadron/server.env
```

Set `SIWS_ORIGIN=https://app.opensquadron.com` and leave `MCP_ISSUER` empty to
use that same HTTPS origin. With the app tunnel and loopback web proxy, set
`MCP_TRUST_PROXY=true` so the provider issues secure cookies and uses HTTPS
resume URLs. Enable proxy trust only when every OAuth route is behind a trusted
TLS edge that replaces incoming forwarding headers. A Cloudflare Access login
redirect can still prevent external connectors from discovering the service.

Set any provider keys needed
for your deployment (`HELIUS_RPC_URL`, `ORBITFLARE_RPC_URL`, `READ_RPC_SECONDARY`,
`CMC_API_KEY`, `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `TELEGRAM_BOT_TOKEN`,
`FCM_SERVICE_ACCOUNT_JSON` or `FCM_SERVICE_ACCOUNT_FILE`,
`MCP_COOKIE_KEYS`, `AGENT_KEY_SECRET`, `AGENT_SQUADRONS`). `AGENT_SQUADRONS` is a
comma-separated list of unique base58 multisig addresses served by the hosted agent
(when empty or unset, the agent host serves no squadrons, even with `AGENT_KEY_SECRET`
set, and unlisted squadrons receive `404 AGENT_NOT_OFFERED`). Optional server-wiring settings are
`TRUSTED_PROXY_PEER` (single IP literal of the local Cloudflare tunnel or reverse
proxy peer so rate limiting reads `CF-Connecting-IP` only from that peer),
`AGENT_BRIEFINGS_DIR` (mode 0700 directory for append-only squadron briefings,
set to `/var/lib/opensquadron/agent-briefings` in `compose.yml`), and
`AGENT_BRIEFING_INTERVAL_MS` (scheduled briefing interval in milliseconds,
default 86400000). Never commit populated values.

## State volume migration

Compose uses the fixed project name `opensquadron-server`, so its named volume is
`opensquadron-server_opensquadron-state`. Earlier deployments created under the
directory project name `ops` stored SQLite and sealed agent keys in
`ops_opensquadron-state`.

Before starting the new container, `deploy.sh --apply` checks both volumes:

- If `ops_opensquadron-state` does not exist, migration is skipped (`STATE-MIGRATION skipped files=0 bytes=0`).
- If `ops_opensquadron-state` exists and `opensquadron-server_opensquadron-state` does not exist, is empty, or holds an interrupted migration marked by `.opensquadron-migrating` (with only migration-owned entries and no `.opensquadron-migrated`), `deploy.sh` stops the old `opensquadron-server` container, cleans only the entries recorded in `.opensquadron-migrating` (refusing if any unexpected file is present), writes `.opensquadron-migrating`, copies legacy contents into `.opensquadron-staging/` preserving owner and modes (`cp -a`), verifies exact file count, total bytes and `opensquadron.sqlite` SHA-256 checksum, moves staged entries into place, re-verifies the destination, atomically writes `.opensquadron-migrated`, removes `.opensquadron-migrating`, and continues (`STATE-MIGRATION copied files=<n> bytes=<n>`). The legacy volume is never deleted.
- If the new volume has a valid `.opensquadron-migrated` completion marker and the running container is not under project `ops`, migration is skipped (`STATE-MIGRATION skipped files=<n> bytes=<n>`).
- If the new volume is non-empty without `.opensquadron-migrated` and without a valid resumable `.opensquadron-migrating` marker (or contains any file not written by the migration), if the running container is still under project `ops` while the new volume already has data, or if the copy or count/byte/checksum verification fails, `deploy.sh` refuses to start the new container (`STATE-MIGRATION refused files=<n> bytes=<n>`) and exits non-zero.

`deploy.sh --check` inspects the volumes read-only and reports the exact `STATE-MIGRATION` decision and reason without modifying any container or volume. When the host cannot read a volume's mountpoint, it reads it through a throwaway helper container (volume mounted read-only, no network, no pull) and asks the image for its `node` user's uid and gid the same way.

- Ownership rule: the server runs as the image's `node` user (uid and gid read from the image) and SQLite creates journal files next to the database, so the state volume root is `node:node` mode 0700, `opensquadron.sqlite` is 0600 and every other entry belongs to `node:node` without group or other bits. The migration applies this after the copy, and the step that writes `.opensquadron-migrated` first verifies it (with file count, bytes and SHA-256) and that `node` can create and delete a file there. The marker itself stays `root:root` 0600: only the root helpers read it, the server never does.
- A complete volume (valid marker) that breaks the rule is reported by `--check` as `STATE-MIGRATION needs_ownership_repair files=<n> bytes=<n>` and changes nothing; `--apply` repairs and re-verifies it, prints `STATE-MIGRATION ownership_repaired files=<n> bytes=<n>`, and only then starts the server.
- When the local health wait fails, `--apply` prints after the `FAIL local=...` line one `CONTAINER opensquadron-server state=<state> restarts=<n> exit_code=<n>` line and the container's last 5 log lines as `LOG ...`, with every run of 24 or more token characters replaced by `[redacted]`. The entrypoint stops with one line when the database directory is not writable, and a failed start names only the error class and short `code` (for example `ERR_SQLITE_ERROR`).

## Use a recorded server image

Use the [paired release procedure](../../../ops/deployment/README.md) with Node 24,
Docker Compose v2, the independently trusted change digest and fresh inventory.
Keep the candidate and fallback images on the host. Preview before any
separately authorized switch. Supply `--env-file`, `--access-env` and `--doh`
as needed on each invocation.

```sh
apps/server/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" inventory.json preflight
apps/server/ops/deploy.sh --apply --release change.json "$APPROVED_SHA256" inventory.json preflight
```

The script verifies the current service and selected local ID before migration.
Every state helper uses that same image with networking and pulling disabled.
The release path refuses to proceed if both state volumes are missing. It
preserves the migration safeguards above. A switch can still change persistent
state. Keep the verified backup and both volumes.

Compose creates the replacement with `--no-start --no-build --pull never`.
The script checks the stopped container's image, starts only its full container
ID and rechecks identity after health. A failure can leave the service stopped.
In this mode diagnostics omit container logs.

For a separately approved rollback, collect a fresh inventory of the actual
state and use the same pinned plan. These commands select the previous image.

```sh
apps/server/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" rollback.json rollback
apps/server/ops/deploy.sh --apply --release change.json "$APPROVED_SHA256" rollback.json rollback
```

No failure automatically rolls back the app or restores a database. Verify
both services with `postflight` or `recovered`. Stubbed tests exercise the
commands locally. Verify Docker support, volume state, the real image pair and
public service health separately on the authorized host.

## Host rollout for a checkout build (Director steps)

1. Preview the deployment plan without modifying the host:

   ```sh
   apps/server/ops/deploy.sh --check
   ```

2. Build and start the container on `127.0.0.1:27461` (pass `--access-env PATH` to verify public hosts through Cloudflare Access, and `--doh URL` if needed; without `--access-env`, Access login redirects are reported as protected, not checked):

   ```sh
   apps/server/ops/deploy.sh --apply --access-env /home/claude/.config/opensquadron/access.env
   ```

3. Merge the `api.opensquadron.com` and `sq-api.claude.do` ingress entries from
   `apps/server/ops/cloudflared-ingress.example.yml` into `/etc/cloudflared/config.yml`
   directly before the final `service: http_status:404` catch-all, create the proxied
   CNAME for `api.opensquadron.com` pointing to
   `00000000-0000-0000-0000-000000000000.cfargotunnel.com`, validate with
   `cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate`, and
   reload `cloudflared.service` with the zero-downtime handover connector recorded in
   `proof/gates/t0.json`.

4. If proxying through Caddy on the host, include `apps/server/ops/Caddyfile.snippet`
   from the host Caddyfile and reload Caddy.

5. Run the health check against loopback and both HTTPS hosts (supplying the
   Cloudflare Access service token when Access is enabled):

   ```sh
   CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... \
     apps/server/ops/health.sh api.opensquadron.com sq-api.claude.do
   ```

## Verification status

- Offline tests and validation (`npm -w @opensquadron/server test`, `npm run typecheck`,
  `apps/server/ops/deploy.sh --check`) run in the worktree with no open TCP port, no
  running container and no external network call.
- The clean-container build and container smoke test ran from a private CI workflow;
  the public repository has no deploy workflow.
- Public HTTPS `GET /v1/health` verification runs on the host after the Director
  applies the steps above.
