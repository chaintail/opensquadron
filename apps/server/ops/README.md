# OpenSquadron server operations

Deployment assets for `@opensquadron/server` (`apps/server`). The server is a
read-path projection and notification host; human signing stays on each device,
which reads and compares accounts from two independent RPC endpoints directly.

## Network and hostnames

Host facts come from `proof/gates/t0.json` and `docs/decisions/owner.json` (`domain`):

- Local bind: `127.0.0.1:27461` (container binds `0.0.0.0:27461` and Docker publishes
  strictly to `127.0.0.1:27461:27461`).
- API hostnames served: `api.opensquadron.com` and `sq-api.claude.do`.
- Web origin (`SIWS_ORIGIN`): `https://app.opensquadron.com` (hosted on Cloudflare Pages).
- MCP hostname: `mcp.opensquadron.com` (mounted in server core at `/mcp`, `/.well-known/oauth-*` and `/oauth/*`).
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

## Configuration

Create one private environment file outside the repository:

```sh
install -d -m 0700 /home/claude/.config/opensquadron
install -m 0600 apps/server/ops/server.env.example /home/claude/.config/opensquadron/server.env
```

Set at least `SIWS_ORIGIN=https://app.opensquadron.com` and any provider keys needed
for your deployment (`HELIUS_RPC_URL`, `ORBITFLARE_RPC_URL`, `READ_RPC_SECONDARY`,
`CMC_API_KEY`, `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `TELEGRAM_BOT_TOKEN`,
`FCM_SERVICE_ACCOUNT_JSON` or `FCM_SERVICE_ACCOUNT_FILE`, `MCP_ISSUER`,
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

`deploy.sh --check` inspects the volumes read-only (never running a container) and reports the exact `STATE-MIGRATION` decision and reason without modifying any container or volume.

## Host rollout (Director steps)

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
- Clean-container build and container smoke test are defined in
  `.github/workflows/server-deploy.yml` (`workflow_dispatch` only, self-hosted
  `[self-hosted, linux, x64, opensquadron-ci]`, zero secrets, no deployment).
- Public HTTPS `GET /v1/health` verification runs on the host after the Director
  applies the steps above.
