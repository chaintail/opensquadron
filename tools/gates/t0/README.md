# G-T0: Cloudflare tokens and tunnel route

Question: do the stored Cloudflare tokens work, and can the existing cloudflared tunnel on do-box route a new API hostname? The result is `proof/gates/t0.json`.

## Answer (2026-12-04)

- Route: `sq-api.claude.do` is a proxied CNAME to tunnel `00000000-0000-0000-0000-000000000000` and has an ingress rule to `http://127.0.0.1:27461`. HTTPS `GET /v1/health` answered 200 from the health responder; with the responder stopped the route answers 502 until the server binds port 27461.
- The tunnel is locally managed: `/etc/cloudflared/config.yml`, run by the root `cloudflared.service`. No stored token can read the tunnel API, and none needs to.
- Tokens: see `tokens` in the proof file. `cloudflare_dns_token` can edit DNS on `claude.do`; `cloudflare_pages_token` can read Pages projects; `cloudflare_r2_token` is expired; `wrangler whoami` fails with every token because none can list accounts or memberships.

## Files

- `health.mjs`: health responder, `node tools/gates/t0/health.mjs <port>`; answers `GET /v1/health` with 200 JSON, binds 127.0.0.1.
- `status.sh`: `status.sh <host>...` prints the HTTPS status code per hostname, redirects not followed.
- `add-route.mjs`: inserts one ingress rule directly before the catch-all and checks every other byte is unchanged. Test: `node --test tools/gates/t0/add-route.test.mjs`.
- `handover.sh`: swaps the live config without an outage. A plain restart of `cloudflared.service` drops every site for up to its 30 s grace period, so a second connector of the same tunnel serves while the main service restarts.

## For SRV-06

Bind the server to `127.0.0.1:27461` and serve `GET /v1/health`; the DNS record and ingress rule are in place. To undo the route: copy `/etc/cloudflared/config.yml.bak-20261204-sq-api` back over the live file with `handover.sh`, and delete DNS record `00000000000000000000000000000000` on zone `claude.do`.
