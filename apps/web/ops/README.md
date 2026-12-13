# OpenSquadron web operations

Private loopback deployment assets for `@opensquadron/web` (`apps/web`). The web
container serves the Vite application and proxies API, MCP and OAuth requests
to the local `@opensquadron/server` container on `127.0.0.1:27461`.

Human signing stays on each device: the browser decodes transactions locally and
compares accounts byte for byte from two independent RPC endpoints (by default
`https://api.mainnet-beta.solana.com` and the same-origin `/v1/rpc` proxy on
`https://app.opensquadron.com`).

## Same-origin API behind Cloudflare Access

Cloudflare Access issues one login session cookie per hostname. A browser loaded
at `https://app.opensquadron.com` cannot call `https://api.opensquadron.com`
directly behind Access because the cross-origin request redirects to the Access
login and fails CORS.

To keep browser traffic on one origin:

- The web bundle is built with `VITE_SERVER_URL=https://app.opensquadron.com`.
- The web container binds strictly to `127.0.0.1:27462` (with Caddy's admin API
  and automatic HTTPS disabled) using host networking so it can reach the
  existing API server on `127.0.0.1:27461` without modifying `opensquadron-server`.
- Requests to `/v1` and `/v1/*` are reverse-proxied to `127.0.0.1:27461` with
  `flush_interval -1` (unbuffered streaming for server-sent events) and full
  WebSocket support. The compatibility prefix `/api/v1` maps to `/v1` without
  changing the method, query or body.

## Hosted connections

Clients connect to `https://app.opensquadron.com/mcp`. The web proxy routes
`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`,
registration, consent, authorization, token exchange and revocation to the same
server. Unknown `/oauth/`, `/mcp/` and `/api/` paths return 404. App navigation
and Android `/.well-known/assetlinks.json` continue to use the static bundle.

Use `https://app.opensquadron.com` as the origin for `VITE_SERVER_URL` and
`SIWS_ORIGIN`. Leave `MCP_ISSUER` blank so discovery uses that origin. Avoid a
path suffix in all three settings. Enable `MCP_TRUST_PROXY=true` on the server
only behind the trusted HTTPS tunnel and this loopback proxy. The proxy sets
the forwarded host and protocol for OAuth cookies and consent redirects.
External connectors that encounter a Cloudflare Access login redirect cannot
complete discovery until public access is approved.

With Caddy v2 installed, run `node --test apps/server/ops/routes.test.ts` from
the repository root for a local round trip. It uses temporary loopback ports,
an in-memory database and a temporary test wallet.

## Files

| File | Purpose |
| --- | --- |
| `Dockerfile` | Multi-stage build: Node 24 compiles `@opensquadron/web`, then `caddy:2-alpine` serves `/srv` as non-root uid/gid 10001 |
| `Dockerfile.dockerignore` | Excludes `.git`, `node_modules`, mobile trees, server code and tests while keeping `docs/decisions/owner.json` and `proof/` |
| `Caddyfile` | Loopback-only (`127.0.0.1:27462`) static server, SPA fallback, cache rules, security headers from `apps/web/public/_headers`, `/healthz`, and API, MCP and OAuth proxy to `127.0.0.1:27461` |
| `compose.yml` | Single-service Compose project `opensquadron-web` (`container_name: opensquadron-web`, host network, read-only rootfs, dropped capabilities, `unless-stopped`) |
| `cloudflared-ingress.example.yml` | Tunnel ingress rule for `app.opensquadron.com` pointing to `http://127.0.0.1:27462` |
| `health.sh` | Probes `127.0.0.1:27462/healthz` and optional HTTPS hosts (with Cloudflare Access service-token headers via stdin); prints one `PASS` or `FAIL` line |
| `deploy.sh` | Read-only config validation (`--check`) and container build/replace/verify (`--apply`, single-line `WEB-DEPLOY PASS\|FAIL ...` output) |
| `ops.test.ts` | Offline verification suite run by `npm -w @opensquadron/web test` |

## Build-time variables

No key, token, or private endpoint enters the bundle. Every build-time variable
read by `apps/web`:

| Variable | Default in build | Effect when empty |
| --- | --- | --- |
| `VITE_SERVER_URL` | `https://app.opensquadron.com` | Disables server API and `/v1/rpc` proxy; set to `https://app.opensquadron.com` for same-origin API calls |
| `VITE_LANDING_SQUADRON` | *(empty)* | Landing screen uses the first wallet/watched squadron, or shows `"No squadron to show"` with a link to `/proof` |
| `VITE_REPO_URL` | *(empty)* | Landing link row omits the `"Source"` button |
| `VITE_APK_URL` | *(empty)* | Landing link row omits the `"Android"` button |
| `ANDROID_CERT_SHA256` | *(empty)* | `/.well-known/assetlinks.json` is not emitted; Android links open in the browser |

## Routing and caching

- `/healthz`: returns `200` with `ok` and `Cache-Control: no-store`.
- `/v1` and `/v1/*`: reverse-proxied to `127.0.0.1:27461` (`flush_interval -1`).
  Unknown `/v1/*` paths return the API server's JSON `404`.
- `/assets/*`: existing hashed files return `200` with
  `Cache-Control: public, max-age=31536000, immutable`; missing assets return `404`.
- `/.well-known/*`: static files only (with `assetlinks.json` JSON/CORS/300s headers
  when present); missing paths return `404`.
- `/_headers` and missing paths with static file extensions (`.js`, `.css`, `.json`,
  `.txt`, `.png`, etc.): return `404` instead of `index.html`.
- `/` and `/index.html`, plus extensionless SPA routes (such as `/settings`,
  `/proof`, `/s/<multisig>/positions`, or unknown browser paths handled by the
  in-app not-found view): serve `/index.html` with `Cache-Control: no-cache`.

## Use a recorded web image

For a release or rollback, use the [paired release procedure](../../../ops/deployment/README.md)
with Node 24, Docker Compose v2, a trusted SHA-256 of the change file and a
fresh inventory. Keep both images locally. From the approved checkout, preview
the candidate and separately authorize the change before applying it.

```sh
apps/web/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" inventory.json preflight
apps/web/ops/deploy.sh --apply --release change.json "$APPROVED_SHA256" inventory.json preflight
```

The script checks the active container, local image IDs and Compose's resolved
image. Build variables such as `VITE_SERVER_URL` were compiled into the selected
image. Compose creates a stopped replacement with `--no-build --pull never`. The
script checks its image ID before starting that exact container and again after
the seven local checks. A release never invokes the checkout build or `--pull`.

If a fallback is separately authorized, use fresh rollback observations and
the same pinned plan. Keep the normal log and free-space protections.

```sh
apps/web/ops/deploy.sh --check --release change.json "$APPROVED_SHA256" rollback.json rollback
apps/web/ops/deploy.sh --apply --release change.json "$APPROVED_SHA256" rollback.json rollback
```

An error can leave a stopped replacement. Inspect the observed state before
any further action. Verify the pair with `postflight` or `recovered` as applicable.
Local fixture tests exercise the scripts with stub commands. The operator still
needs to verify Compose support, the real images, routing and public health.

## Operator steps for a checkout build

`app.opensquadron.com` sits behind Cloudflare Access until launch. Nothing in
`deploy.sh` edits cloudflared, DNS, firewall, or host proxies.

1. Validate the local configuration without building or changing the host:

   ```sh
   apps/web/ops/deploy.sh --check
   ```

2. Build and start only the `opensquadron-web` container on `127.0.0.1:27462`:

   ```sh
   apps/web/ops/deploy.sh --apply
   ```

3. Add these two ingress lines to `/etc/cloudflared/config.yml` directly before
   the final `service: http_status:404` catch-all (leaving every existing entry
   untouched):

   ```yaml
     - hostname: app.opensquadron.com
       service: http://127.0.0.1:27462
   ```

4. Create a proxied CNAME record for `app.opensquadron.com` pointing to
   `00000000-0000-0000-0000-000000000000.cfargotunnel.com`, verify Cloudflare
   Access protects `app.opensquadron.com`, validate the tunnel config:

   ```sh
   cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate
   ```

   and reload `cloudflared.service` with the zero-downtime handover connector
   recorded in `proof/gates/t0.json`, using a free loopback metrics port other
   than `27462` (for example `127.0.0.1:27463`).

5. Verify loopback and public HTTPS health (passing the Cloudflare Access service
   token in the environment):

   ```sh
   CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... \
     apps/web/ops/health.sh app.opensquadron.com
   ```
