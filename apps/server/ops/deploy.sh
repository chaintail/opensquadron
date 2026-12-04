#!/usr/bin/env bash
# OpenSquadron server deployment script.
#
# Usage:
#   apps/server/ops/deploy.sh --check [--env-file PATH] [--host HOST ...]
#   apps/server/ops/deploy.sh --apply [--env-file PATH] [--no-pull] [--host HOST ...]
#
# --check performs read-only validation and prints every step --apply and the
# Director would run. It starts no service or container, opens no port, and
# modifies no file.
#
# --apply builds and starts the server container bound strictly to 127.0.0.1:27461
# via Docker Compose and verifies /v1/health. It never modifies Caddy, cloudflared,
# DNS, systemd or firewall configuration; those host steps stay explicit.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
DOCKERFILE="$SCRIPT_DIR/Dockerfile"
ENTRYPOINT_FILE="$SCRIPT_DIR/entrypoint.sh"
ENV_EXAMPLE="$SCRIPT_DIR/server.env.example"
CADDY_SNIPPET="$SCRIPT_DIR/Caddyfile.snippet"
TUNNEL_EXAMPLE="$SCRIPT_DIR/cloudflared-ingress.example.yml"
HEALTH_SCRIPT="$SCRIPT_DIR/health.sh"
GATE_T0="$REPO_ROOT/proof/gates/t0.json"
OWNER_DECISIONS="$REPO_ROOT/docs/decisions/owner.json"

MODE=""
ENV_FILE="${OPENSQUADRON_ENV_FILE:-/home/claude/.config/opensquadron/server.env}"
PULL_BASE=1
WAIT_SECONDS=30
HOSTS=()

usage() {
  cat >&2 <<'EOF'
Usage:
  apps/server/ops/deploy.sh --check [--env-file PATH] [--host HOST ...]
  apps/server/ops/deploy.sh --apply [--env-file PATH] [--no-pull] [--wait SEC] [--host HOST ...]
EOF
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --apply)
      MODE="apply"
      shift
      ;;
    --env-file)
      [ "$#" -ge 2 ] || usage
      ENV_FILE="$2"
      shift 2
      ;;
    --no-pull)
      PULL_BASE=0
      shift
      ;;
    --wait)
      [ "$#" -ge 2 ] || usage
      WAIT_SECONDS="$2"
      shift 2
      ;;
    --host)
      [ "$#" -ge 2 ] || usage
      HOSTS+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      usage
      ;;
  esac
done

if [ -z "$MODE" ]; then
  usage
fi

case "$ENV_FILE" in
  /*) ;;
  *) ENV_FILE="$(pwd)/$ENV_FILE" ;;
esac

case "$WAIT_SECONDS" in
  ''|*[!0-9]*)
    printf 'FAIL invalid --wait value\n' >&2
    exit 2
    ;;
esac

for required in \
  "$COMPOSE_FILE" \
  "$DOCKERFILE" \
  "$ENTRYPOINT_FILE" \
  "$ENV_EXAMPLE" \
  "$CADDY_SNIPPET" \
  "$TUNNEL_EXAMPLE" \
  "$HEALTH_SCRIPT" \
  "$GATE_T0" \
  "$OWNER_DECISIONS"
do
  if [ ! -f "$required" ]; then
    printf 'FAIL missing required file: %s\n' "$required" >&2
    exit 1
  fi
done

read_gate_facts() {
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const t0 = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const owner = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const domain = owner.decisions.find((d) => d.key === "domain");
      const apiHost = domain?.answer?.api || "api.opensquadron.com";
      const appHost = domain?.answer?.host || "app.opensquadron.com";
      const mcpHost = domain?.answer?.mcp || "mcp.opensquadron.com";
      const legacyHost = t0.hostname || "sq-api.claude.do";
      const tunnelId = t0.tunnel?.id || "";
      const tunnelConfig = t0.tunnel?.config_file || "/etc/cloudflared/config.yml";
      console.log([apiHost, legacyHost, appHost, mcpHost, tunnelId, tunnelConfig].join("\t"));
    ' "$GATE_T0" "$OWNER_DECISIONS"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
t0 = json.load(open(sys.argv[1], encoding="utf-8"))
owner = json.load(open(sys.argv[2], encoding="utf-8"))
domain = next((d for d in owner["decisions"] if d.get("key") == "domain"), {})
ans = domain.get("answer") or {}
vals = [
    ans.get("api", "api.opensquadron.com"),
    t0.get("hostname", "sq-api.claude.do"),
    ans.get("host", "app.opensquadron.com"),
    ans.get("mcp", "mcp.opensquadron.com"),
    (t0.get("tunnel") or {}).get("id", ""),
    (t0.get("tunnel") or {}).get("config_file", "/etc/cloudflared/config.yml"),
]
print("\t".join(vals))
' "$GATE_T0" "$OWNER_DECISIONS"
  else
    printf 'api.opensquadron.com\tsq-api.claude.do\tapp.opensquadron.com\tmcp.opensquadron.com\t00000000-0000-0000-0000-000000000000\t/etc/cloudflared/config.yml\n'
  fi
}

IFS=$'\t' read -r API_HOST LEGACY_HOST APP_HOST MCP_HOST TUNNEL_ID TUNNEL_CONFIG <<<"$(read_gate_facts)"

if [ "${#HOSTS[@]}" -eq 0 ]; then
  HOSTS=("$API_HOST" "$LEGACY_HOST")
fi

inspect_env_file() {
  local path="$1"
  if [ ! -e "$path" ]; then
    printf 'missing'
    return 0
  fi
  if [ -L "$path" ] || [ ! -f "$path" ]; then
    printf 'not_regular_file'
    return 0
  fi
  local mode=""
  mode=$(stat -c '%a' "$path" 2>/dev/null || stat -f '%Lp' "$path" 2>/dev/null || printf 'unknown')
  if [ "$mode" != "600" ]; then
    printf 'mode_%s_expected_600' "$mode"
    return 0
  fi
  if ! grep -qE '^SIWS_ORIGIN=https://[^[:space:]]+$' "$path"; then
    printf 'missing_https_SIWS_ORIGIN'
    return 0
  fi
  printf 'ok'
}

ENV_STATUS=$(inspect_env_file "$ENV_FILE")
DOCKER_STATUS="missing"
COMPOSE_STATUS="missing"
if command -v docker >/dev/null 2>&1; then
  DOCKER_STATUS="cli_present"
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_STATUS="available"
  fi
fi

BUILD_CMD=(docker compose -f "$COMPOSE_FILE" build)
if [ "$PULL_BASE" -eq 1 ]; then
  BUILD_CMD+=(--pull)
fi
UP_CMD=(docker compose -f "$COMPOSE_FILE" up -d --remove-orphans)

if [ "$MODE" = "check" ]; then
  cat <<EOF
OpenSquadron server deploy check (read-only; no host changes performed)
  repo_root:      $REPO_ROOT
  compose_file:   $COMPOSE_FILE
  dockerfile:     $DOCKERFILE
  listen_local:   127.0.0.1:27461
  env_file:       $ENV_FILE (status: $ENV_STATUS)
  docker_cli:     $DOCKER_STATUS (compose: $COMPOSE_STATUS)
  api_host:       $API_HOST (behind Cloudflare Access until launch)
  legacy_host:    $LEGACY_HOST (from proof/gates/t0.json)
  web_origin:     https://$APP_HOST (expected SIWS_ORIGIN)
  mcp_host:       $MCP_HOST (reserved until mcp-host is mounted in core)
  tunnel_id:      $TUNNEL_ID
  tunnel_config:  $TUNNEL_CONFIG

Planned container steps (executed only with --apply):
  1. Require $ENV_FILE to be a private regular file (mode 0600) with HTTPS SIWS_ORIGIN.
  2. Build image from repo root:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${BUILD_CMD[*]}
  3. Start container published only on host loopback 127.0.0.1:27461:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${UP_CMD[*]}
  4. Verify local health (timeout ${WAIT_SECONDS}s):
       $HEALTH_SCRIPT

Manual Director host steps (never modified automatically by deploy.sh):
  A. Ensure $ENV_FILE exists (chmod 700 parent dir, chmod 600 file) based on:
       $ENV_EXAMPLE
  B. Ensure Cloudflare DNS has proxied CNAME records pointing to
       ${TUNNEL_ID}.cfargotunnel.com
     for both $LEGACY_HOST (already created by G-T0) and $API_HOST.
  C. Merge the OpenSquadron ingress rules from:
       $TUNNEL_EXAMPLE
     into $TUNNEL_CONFIG directly before the final http_status:404 catch-all, then run:
       cloudflared tunnel --config $TUNNEL_CONFIG ingress validate
     and reload cloudflared.service with the zero-downtime handover connector from proof/gates/t0.json.
  D. If routing through Caddy on the host, include:
       $CADDY_SNIPPET
  E. Verify public HTTPS health with Cloudflare Access service-token headers in the environment:
       CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... $HEALTH_SCRIPT ${HOSTS[*]}
EOF
  exit 0
fi

# --apply mode (Director host execution)
if [ "$ENV_STATUS" != "ok" ]; then
  printf 'FAIL env_file %s (%s); copy %s and chmod 600 with HTTPS SIWS_ORIGIN\n' \
    "$ENV_FILE" "$ENV_STATUS" "$ENV_EXAMPLE" >&2
  exit 1
fi

if [ "$COMPOSE_STATUS" != "available" ]; then
  printf 'FAIL docker compose is not available on this host\n' >&2
  exit 1
fi

export OPENSQUADRON_ENV_FILE="$ENV_FILE"

"${BUILD_CMD[@]}"
"${UP_CMD[@]}"

HEALTHY=0
i=0
while [ "$i" -lt "$WAIT_SECONDS" ]; do
  if "$HEALTH_SCRIPT" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$HEALTHY" -ne 1 ]; then
  "$HEALTH_SCRIPT" || true
  exit 1
fi

"$HEALTH_SCRIPT" "${HOSTS[@]}"
