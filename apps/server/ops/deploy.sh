#!/usr/bin/env bash
# OpenSquadron server deployment script.
#
# Usage:
#   apps/server/ops/deploy.sh --check [--env-file PATH] [--access-env PATH] [--doh URL] [--host HOST ...]
#   apps/server/ops/deploy.sh --apply [--env-file PATH] [--access-env PATH] [--doh URL] [--no-pull] [--wait SEC] [--host HOST ...]
#
# --check performs read-only validation and prints every step --apply and the
# Director would run. It starts no service or container, opens no port, and
# modifies no file.
#
# --apply builds and starts the server container bound strictly to 127.0.0.1:27461
# via Docker Compose (project name opensquadron-server) and verifies /v1/health.
# It never modifies Caddy, cloudflared, DNS, systemd or firewall configuration;
# those host steps stay explicit.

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
PROJECT_NAME="opensquadron-server"
CONTAINER_NAME="opensquadron-server"

MODE=""
ENV_FILE="${OPENSQUADRON_ENV_FILE:-/home/claude/.config/opensquadron/server.env}"
ACCESS_ENV_FILE="${OPENSQUADRON_ACCESS_ENV_FILE:-}"
DOH_URL="${OPENSQUADRON_DOH_URL:-}"
PULL_BASE=1
WAIT_SECONDS=30
HOSTS=()

usage() {
  cat >&2 <<'EOF'
Usage:
  apps/server/ops/deploy.sh --check [--env-file PATH] [--access-env PATH] [--doh URL] [--host HOST ...]
  apps/server/ops/deploy.sh --apply [--env-file PATH] [--access-env PATH] [--doh URL] [--no-pull] [--wait SEC] [--host HOST ...]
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
    --access-env)
      [ "$#" -ge 2 ] || usage
      ACCESS_ENV_FILE="$2"
      shift 2
      ;;
    --doh)
      [ "$#" -ge 2 ] || usage
      DOH_URL="$2"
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

if [ -n "$ACCESS_ENV_FILE" ]; then
  case "$ACCESS_ENV_FILE" in
    /*) ;;
    *) ACCESS_ENV_FILE="$(pwd)/$ACCESS_ENV_FILE" ;;
  esac
fi

if [ -n "$DOH_URL" ]; then
  case "$DOH_URL" in
    https://?*) ;;
    *)
      printf 'FAIL invalid --doh URL (expected https://...)\n' >&2
      exit 2
      ;;
  esac
fi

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

ACCESS_ID=""
ACCESS_SECRET=""
ACCESS_SOURCE="none"
ACCESS_ENV_STATUS="not_set"

parse_access_env_file() {
  local path="$1"
  local line="" key="" val="" id="" secret=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    case "$line" in
      export\ *) line="${line#export }" ;;
    esac
    case "$line" in
      CF_ACCESS_CLIENT_ID=*|CF_ACCESS_CLIENT_SECRET=*)
        key="${line%%=*}"
        val="${line#*=}"
        case "$val" in
          \"*\") val="${val#\"}" ; val="${val%\"}" ;;
          \'*\') val="${val#\'}" ; val="${val%\'}" ;;
        esac
        if [ "$key" = "CF_ACCESS_CLIENT_ID" ]; then
          id="$val"
        else
          secret="$val"
        fi
        ;;
    esac
  done <"$path"
  if [ -z "$id" ] || [ -z "$secret" ]; then
    return 1
  fi
  case "$id$secret" in
    *$'\n'*|*$'\r'*|*'"'*|*\\*)
      return 2
      ;;
  esac
  ACCESS_ID="$id"
  ACCESS_SECRET="$secret"
  return 0
}

inspect_access_env() {
  if [ -n "$ACCESS_ENV_FILE" ]; then
    ACCESS_SOURCE="file"
    if [ ! -e "$ACCESS_ENV_FILE" ]; then
      ACCESS_ENV_STATUS="missing"
      return 0
    fi
    if [ -L "$ACCESS_ENV_FILE" ] || [ ! -f "$ACCESS_ENV_FILE" ]; then
      ACCESS_ENV_STATUS="not_regular_file"
      return 0
    fi
    local mode=""
    mode=$(stat -c '%a' "$ACCESS_ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ACCESS_ENV_FILE" 2>/dev/null || printf 'unknown')
    if [ "$mode" != "600" ] && [ "$mode" != "400" ]; then
      ACCESS_ENV_STATUS="mode_${mode}_expected_600"
      return 0
    fi
    local rc=0
    parse_access_env_file "$ACCESS_ENV_FILE" || rc=$?
    if [ "$rc" -eq 1 ]; then
      ACCESS_ENV_STATUS="missing_CF_ACCESS_CLIENT_ID_or_SECRET"
      return 0
    elif [ "$rc" -eq 2 ]; then
      ACCESS_ENV_STATUS="invalid_characters"
      return 0
    fi
    ACCESS_ENV_STATUS="ok"
    return 0
  fi

  if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    ACCESS_SOURCE="env"
    ACCESS_ID="$CF_ACCESS_CLIENT_ID"
    ACCESS_SECRET="$CF_ACCESS_CLIENT_SECRET"
    ACCESS_ENV_STATUS="env_ok"
  elif [ -n "${CF_ACCESS_CLIENT_ID:-}" ] || [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    ACCESS_SOURCE="env"
    ACCESS_ENV_STATUS="env_incomplete"
  fi
}

ENV_STATUS=$(inspect_env_file "$ENV_FILE")
inspect_access_env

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

HEALTH_PUBLIC_ARGS=()
if [ -n "$DOH_URL" ]; then
  HEALTH_PUBLIC_ARGS+=(--doh "$DOH_URL")
fi

if [ "$MODE" = "check" ]; then
  if [ "$ACCESS_SOURCE" = "file" ]; then
    ACCESS_DISPLAY="$ACCESS_ENV_FILE (status: $ACCESS_ENV_STATUS)"
    PUBLIC_CHECK_CMD="CF_ACCESS_CLIENT_ID=<from --access-env> CF_ACCESS_CLIENT_SECRET=<from --access-env> $HEALTH_SCRIPT"
  elif [ "$ACCESS_SOURCE" = "env" ]; then
    ACCESS_DISPLAY="environment (status: $ACCESS_ENV_STATUS)"
    PUBLIC_CHECK_CMD="CF_ACCESS_CLIENT_ID=<from env> CF_ACCESS_CLIENT_SECRET=<from env> $HEALTH_SCRIPT"
  else
    ACCESS_DISPLAY="not set (Access login redirects treated as protected, not checked)"
    PUBLIC_CHECK_CMD="$HEALTH_SCRIPT --allow-access-redirect"
  fi
  if [ "${#HEALTH_PUBLIC_ARGS[@]}" -gt 0 ]; then
    PUBLIC_CHECK_CMD="$PUBLIC_CHECK_CMD ${HEALTH_PUBLIC_ARGS[*]}"
  fi
  PUBLIC_CHECK_CMD="$PUBLIC_CHECK_CMD ${HOSTS[*]}"

  cat <<EOF
OpenSquadron server deploy check (read-only; no host changes performed)
  repo_root:      $REPO_ROOT
  compose_file:   $COMPOSE_FILE
  project_name:   $PROJECT_NAME
  container_name: $CONTAINER_NAME
  dockerfile:     $DOCKERFILE
  listen_local:   127.0.0.1:27461
  env_file:       $ENV_FILE (status: $ENV_STATUS)
  access_env:     $ACCESS_DISPLAY
  doh_url:        ${DOH_URL:-none}
  docker_cli:     $DOCKER_STATUS (compose: $COMPOSE_STATUS)
  api_host:       $API_HOST (behind Cloudflare Access until launch)
  legacy_host:    $LEGACY_HOST (from proof/gates/t0.json)
  web_origin:     https://$APP_HOST (expected SIWS_ORIGIN)
  mcp_host:       $MCP_HOST (mounted in server core at /mcp and /.well-known/oauth-*)
  tunnel_id:      $TUNNEL_ID
  tunnel_config:  $TUNNEL_CONFIG

Planned container steps (executed only with --apply):
  1. Require $ENV_FILE to be a private regular file (mode 0600) with HTTPS SIWS_ORIGIN.
  2. Build image from repo root:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${BUILD_CMD[*]}
  3. If container opensquadron-server exists under another Compose project (for example "ops"), stop and remove it by fixed name before Compose up:
       docker stop opensquadron-server && docker rm opensquadron-server
  4. Start container under Compose project $PROJECT_NAME published only on host loopback 127.0.0.1:27461:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${UP_CMD[*]}
  5. Verify local health (timeout ${WAIT_SECONDS}s):
       $HEALTH_SCRIPT
  6. Verify public hosts:
       $PUBLIC_CHECK_CMD

Manual Director host steps (never modified automatically by deploy.sh):
  A. Ensure $ENV_FILE exists (chmod 700 parent dir, chmod 600 file) based on:
       $ENV_EXAMPLE
  B. Ensure Cloudflare DNS has proxied CNAME records pointing to
       ${TUNNEL_ID}.cfargotunnel.com
     for $LEGACY_HOST (already created by G-T0), $API_HOST and $MCP_HOST.
  C. Merge the OpenSquadron ingress rules from:
       $TUNNEL_EXAMPLE
     into $TUNNEL_CONFIG directly before the final http_status:404 catch-all, then run:
       cloudflared tunnel --config $TUNNEL_CONFIG ingress validate
     and reload cloudflared.service with the zero-downtime handover connector from proof/gates/t0.json.
  D. If routing through Caddy on the host, include:
       $CADDY_SNIPPET
  E. Verify public HTTPS health through Cloudflare Access with --access-env PATH (or CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in the environment):
       $HEALTH_SCRIPT${DOH_URL:+ --doh $DOH_URL} ${HOSTS[*]}
EOF
  exit 0
fi

# --apply mode (Director host execution)
if [ "$ENV_STATUS" != "ok" ]; then
  printf 'FAIL env_file %s (%s); copy %s and chmod 600 with HTTPS SIWS_ORIGIN\n' \
    "$ENV_FILE" "$ENV_STATUS" "$ENV_EXAMPLE" >&2
  exit 1
fi

if [ "$ACCESS_SOURCE" = "file" ] && [ "$ACCESS_ENV_STATUS" != "ok" ]; then
  printf 'FAIL access_env %s (%s); require mode 0600 file with CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET\n' \
    "$ACCESS_ENV_FILE" "$ACCESS_ENV_STATUS" >&2
  exit 1
fi

if [ "$ACCESS_SOURCE" = "env" ] && [ "$ACCESS_ENV_STATUS" != "env_ok" ]; then
  printf 'FAIL access_env environment (%s); set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET\n' \
    "$ACCESS_ENV_STATUS" >&2
  exit 1
fi

if [ "$COMPOSE_STATUS" != "available" ]; then
  printf 'FAIL docker compose is not available on this host\n' >&2
  exit 1
fi

export OPENSQUADRON_ENV_FILE="$ENV_FILE"

"${BUILD_CMD[@]}"

# Remove a container left under an older Compose project name (such as "ops")
# using the fixed container name so Compose project opensquadron-server can take over cleanly.
if docker container inspect opensquadron-server >/dev/null 2>&1; then
  EXISTING_PROJECT=$(docker container inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' opensquadron-server 2>/dev/null || true)
  if [ "$EXISTING_PROJECT" != "opensquadron-server" ]; then
    printf 'Removing container opensquadron-server from previous Compose project (%s)\n' "${EXISTING_PROJECT:-none}"
    docker stop opensquadron-server >/dev/null 2>&1 || true
    docker rm opensquadron-server >/dev/null
  fi
fi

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

if [ "$ACCESS_SOURCE" != "none" ]; then
  CF_ACCESS_CLIENT_ID="$ACCESS_ID" CF_ACCESS_CLIENT_SECRET="$ACCESS_SECRET" \
    "$HEALTH_SCRIPT" "${HEALTH_PUBLIC_ARGS[@]}" "${HOSTS[@]}"
else
  HEALTH_RC=0
  HEALTH_OUT=$("$HEALTH_SCRIPT" --allow-access-redirect "${HEALTH_PUBLIC_ARGS[@]}" "${HOSTS[@]}") || HEALTH_RC=$?
  printf '%s\n' "$HEALTH_OUT"
  if [ "$HEALTH_RC" -ne 0 ]; then
    exit "$HEALTH_RC"
  fi
  case "$HEALTH_OUT" in
    *=protected_not_checked*)
      printf 'INFO public host redirected to Cloudflare Access login without a token: protected, not checked (pass --access-env PATH to check through Access)\n'
      ;;
  esac
fi
