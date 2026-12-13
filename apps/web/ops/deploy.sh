#!/usr/bin/env bash
# OpenSquadron web deployment script.
#
# Usage:
#   apps/web/ops/deploy.sh --check [--log-file PATH]
#   apps/web/ops/deploy.sh --apply [--pull] [--no-pull] [--wait SEC] [--log-file PATH]
#
# Add --release CHANGE_JSON SHA256 INVENTORY_JSON preflight|rollback to either mode
# to select a verified local image in place of the default checkout build.
#
# --check performs read-only validation of the deployment configuration and
# prints the plan. It builds nothing, starts nothing, opens no port, and edits
# no file.
#
# --apply builds opensquadron-web:local from the current checkout (writing all
# build and compose logs to --log-file, never to stdout), replaces only the
# container named opensquadron-web on 127.0.0.1:27462, waits for health, runs
# local verification checks, and prints exactly one line:
#   WEB-DEPLOY PASS|FAIL commit=<sha> image=<id> port=27462 checks=<n>/<m>
#
# Never stops, restarts, rebuilds or reconfigures opensquadron-server or any
# other container, network, volume, cloudflared, DNS, firewall or host proxy.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
DOCKERFILE="$SCRIPT_DIR/Dockerfile"
DOCKERIGNORE="$SCRIPT_DIR/Dockerfile.dockerignore"
CADDYFILE="$SCRIPT_DIR/Caddyfile"
TUNNEL_EXAMPLE="$SCRIPT_DIR/cloudflared-ingress.example.yml"
HEALTH_SCRIPT="$SCRIPT_DIR/health.sh"
README_FILE="$SCRIPT_DIR/README.md"
HEADERS_FILE="$REPO_ROOT/apps/web/public/_headers"
GATE_T0="$REPO_ROOT/proof/gates/t0.json"
OWNER_DECISIONS="$REPO_ROOT/docs/decisions/owner.json"

PROJECT_NAME="opensquadron-web"
CONTAINER_NAME="opensquadron-web"
IMAGE_TAG="opensquadron-web:local"
WEB_PORT="27462"
API_PORT="27461"
MIN_FREE_KIB="31457280" # 30 GiB

MODE=""
RELEASE_ARGS=()
REQUESTED_PULL=0
PULL_BASE=0
WAIT_SECONDS=30
LOG_FILE="${OPENSQUADRON_WEB_DEPLOY_LOG:-/tmp/opensquadron-web-deploy.log}"

usage() {
  cat >&2 <<'EOF'
Usage:
  apps/web/ops/deploy.sh --check [--log-file PATH]
  apps/web/ops/deploy.sh --apply [--pull] [--no-pull] [--wait SEC] [--log-file PATH]
  Optional for either mode: --release CHANGE_JSON SHA256 INVENTORY_JSON preflight|rollback
EOF
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      [ "$#" -ge 5 ] && [ "${#RELEASE_ARGS[@]}" -eq 0 ] || usage
      RELEASE_ARGS=("$2" "$3" "$4" "$5")
      shift 5
      ;;
    --check)
      [ -z "$MODE" ] || usage
      MODE="check"
      shift
      ;;
    --apply)
      [ -z "$MODE" ] || usage
      MODE="apply"
      shift
      ;;
    --pull)
      REQUESTED_PULL=1
      PULL_BASE=1
      shift
      ;;
    --no-pull)
      PULL_BASE=0
      shift
      ;;
    --wait)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      WAIT_SECONDS="$2"
      shift 2
      ;;
    --log-file)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      LOG_FILE="$2"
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

if [ -z "$MODE" ] || { [ "${#RELEASE_ARGS[@]}" -gt 0 ] && [ "$REQUESTED_PULL" -eq 1 ]; }; then
  usage
fi

case "$WAIT_SECONDS" in
  ''|*[!0-9]*)
    printf 'FAIL invalid --wait value\n' >&2
    exit 2
    ;;
esac

if [ "$WAIT_SECONDS" -lt 1 ]; then
  printf 'FAIL invalid --wait value\n' >&2
  exit 2
fi

read_gate_facts() {
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const t0 = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const owner = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const domain = owner.decisions.find((d) => d.key === "domain");
      const appHost = domain?.answer?.host || "app.opensquadron.com";
      const apiHost = domain?.answer?.api || "api.opensquadron.com";
      const tunnelId = t0.tunnel?.id || "";
      const tunnelConfig = t0.tunnel?.config_file || "/etc/cloudflared/config.yml";
      console.log([appHost, apiHost, tunnelId, tunnelConfig].join("\t"));
    ' "$GATE_T0" "$OWNER_DECISIONS"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
t0 = json.load(open(sys.argv[1], encoding="utf-8"))
owner = json.load(open(sys.argv[2], encoding="utf-8"))
domain = next((d for d in owner["decisions"] if d.get("key") == "domain"), {})
ans = domain.get("answer") or {}
vals = [
    ans.get("host", "app.opensquadron.com"),
    ans.get("api", "api.opensquadron.com"),
    (t0.get("tunnel") or {}).get("id", ""),
    (t0.get("tunnel") or {}).get("config_file", "/etc/cloudflared/config.yml"),
]
print("\t".join(vals))
' "$GATE_T0" "$OWNER_DECISIONS"
  else
    printf 'app.opensquadron.com\tapi.opensquadron.com\t00000000-0000-0000-0000-000000000000\t/etc/cloudflared/config.yml\n'
  fi
}

validate_required_files() {
  for required in \
    "$COMPOSE_FILE" \
    "$DOCKERFILE" \
    "$DOCKERIGNORE" \
    "$CADDYFILE" \
    "$TUNNEL_EXAMPLE" \
    "$HEALTH_SCRIPT" \
    "$README_FILE" \
    "$HEADERS_FILE" \
    "$GATE_T0" \
    "$OWNER_DECISIONS"
  do
    if [ ! -f "$required" ]; then
      printf 'missing required file: %s\n' "$required" >&2
      return 1
    fi
  done
  return 0
}

validate_caddyfile_static() {
  IFS=$'\t' read -r APP_HOST API_HOST TUNNEL_ID TUNNEL_CONFIG <<<"$(read_gate_facts)"
  grep -qE '^\s*admin\s+off\s*$' "$CADDYFILE" || { printf 'Caddyfile missing admin off\n' >&2; return 1; }
  grep -qE '^\s*auto_https\s+off\s*$' "$CADDYFILE" || { printf 'Caddyfile missing auto_https off\n' >&2; return 1; }
  grep -qE '^\s*bind\s+127\.0\.0\.1\s*$' "$CADDYFILE" || { printf 'Caddyfile must bind 127.0.0.1\n' >&2; return 1; }
  grep -qE "^http://:${WEB_PORT}[[:space:]]*\{" "$CADDYFILE" || { printf 'Caddyfile must serve port %s\n' "$WEB_PORT" >&2; return 1; }
  grep -qE "reverse_proxy[[:space:]]+127\.0\.0\.1:${API_PORT}" "$CADDYFILE" || { printf 'Caddyfile must proxy to 127.0.0.1:%s\n' "$API_PORT" >&2; return 1; }
  grep -qE 'flush_interval[[:space:]]+-1' "$CADDYFILE" || { printf 'Caddyfile must set flush_interval -1\n' >&2; return 1; }
  grep -qF '@api path /v1 /v1/* /mcp ' "$CADDYFILE" || { printf 'Caddyfile missing API and MCP routes\n' >&2; return 1; }
  grep -qF '@metadata path /.well-known/oauth-protected-resource /.well-known/oauth-authorization-server' "$CADDYFILE" || { printf 'Caddyfile missing OAuth discovery\n' >&2; return 1; }
  grep -qF "header_up X-Forwarded-Host $APP_HOST" "$CADDYFILE" || { printf 'Caddyfile OAuth host must match %s\n' "$APP_HOST" >&2; return 1; }
  grep -qE 'handle[[:space:]]+/healthz' "$CADDYFILE" || { printf 'Caddyfile missing /healthz\n' >&2; return 1; }
  if grep -qE '0\.0\.0\.0|\[::\]' "$CADDYFILE"; then
    printf 'Caddyfile must not bind non-loopback address\n' >&2
    return 1
  fi
  return 0
}

free_kib_for() {
  df -Pk "$1" | awk 'NR==2 {print $4}'
}

FREE_KIB=$(free_kib_for "$REPO_ROOT")
FREE_GIB=$((FREE_KIB / 1048576))
DISK_STATUS="ok"
if [ "$FREE_KIB" -lt "$MIN_FREE_KIB" ]; then
  DISK_STATUS="below_30GiB"
fi

DOCKER_STATUS="missing"
COMPOSE_STATUS="missing"
if command -v docker >/dev/null 2>&1; then
  DOCKER_STATUS="cli_present"
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_STATUS="available"
  fi
fi

COMMIT_SHA=$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || printf 'unknown')
SERVER_URL="${VITE_SERVER_URL:-https://app.opensquadron.com}"

BUILD_CMD=(docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" build)
if [ "$PULL_BASE" -eq 1 ]; then
  BUILD_CMD+=(--pull)
fi
UP_CMD=(docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d --force-recreate --no-deps web)

IMAGE_PLAN="Build image from current checkout (output logged to $LOG_FILE)
       ${BUILD_CMD[*]}"
START_PLAN="${UP_CMD[*]}"
if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
  source "$REPO_ROOT/apps/server/ops/release.sh"
  release_prepare web "${RELEASE_ARGS[@]}" || exit 1
  COMMIT_SHA=$RELEASE_COMMIT
  SERVER_URL="fixed in the selected image"
fi

if [ "$MODE" = "check" ]; then
  validate_required_files
  validate_caddyfile_static

  COMPOSE_CONFIG_STATUS="skipped_no_compose"
  if [ "$COMPOSE_STATUS" = "available" ]; then
    if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
      COMPOSE_CONFIG_STATUS="verified local image"
    elif docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" config -q >/dev/null 2>&1; then
      COMPOSE_CONFIG_STATUS="valid"
    else
      printf 'FAIL compose.yml validation failed\n' >&2
      exit 1
    fi
  fi

  cat <<EOF
OpenSquadron web deploy check (read-only; no build or host changes performed)
  repo_root:      $REPO_ROOT
  commit:         $COMMIT_SHA
  compose_file:   $COMPOSE_FILE (status: $COMPOSE_CONFIG_STATUS)
  dockerfile:     $DOCKERFILE
  caddyfile:      $CADDYFILE (status: valid)
  project_name:   $PROJECT_NAME
  container_name: $CONTAINER_NAME
  listen_local:   127.0.0.1:$WEB_PORT (host network, loopback bind only, admin off)
  upstream_api:   127.0.0.1:$API_PORT (same-origin /v1, /api/v1, /mcp and OAuth)
  mcp_endpoint:   https://$APP_HOST/mcp
  oauth_issuer:   https://$APP_HOST
  vite_server:    $SERVER_URL
  free_disk:      ${FREE_GIB}GiB (status: $DISK_STATUS, minimum: 30GiB)
  docker_cli:     $DOCKER_STATUS (compose: $COMPOSE_STATUS)
  app_host:       $APP_HOST (behind Cloudflare Access until launch)
  api_host:       $API_HOST
  tunnel_id:      $TUNNEL_ID
  tunnel_config:  $TUNNEL_CONFIG
  log_file:       $LOG_FILE

Planned container steps (executed only with --apply):
  1. Require at least 30 GiB free disk.
  2. $IMAGE_PLAN
  3. Replace only container $CONTAINER_NAME listening on 127.0.0.1:$WEB_PORT:
       $START_PLAN
  4. Wait for health (timeout ${WAIT_SECONDS}s) and run 7 local loopback checks:
       $HEALTH_SCRIPT

Manual operator host steps (never modified automatically by deploy.sh):
  A. Add these two lines to $TUNNEL_CONFIG directly before service: http_status:404:
       - hostname: $APP_HOST
         service: http://127.0.0.1:$WEB_PORT
  B. Create a proxied CNAME record for $APP_HOST pointing to
       ${TUNNEL_ID}.cfargotunnel.com
     and ensure Cloudflare Access protects $APP_HOST until launch.
  C. Validate and reload cloudflared using a handover metrics port other than $WEB_PORT:
       cloudflared tunnel --config $TUNNEL_CONFIG ingress validate
  D. Verify public HTTPS health with Cloudflare Access service-token headers:
       CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... $HEALTH_SCRIPT $APP_HOST
EOF
  exit 0
fi

# --apply mode: replace only opensquadron-web, verify, print one line.
TOTAL_CHECKS=7
PASSED_CHECKS=0
IMAGE_ID="none"
if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then IMAGE_ID=$RELEASE_IMAGE; fi

report_and_exit() {
  local status="$1"
  local rc="$2"
  printf 'WEB-DEPLOY %s commit=%s image=%s port=%s checks=%d/%d\n' \
    "$status" "$COMMIT_SHA" "$IMAGE_ID" "$WEB_PORT" "$PASSED_CHECKS" "$TOTAL_CHECKS"
  exit "$rc"
}

{
  printf '=== opensquadron-web deploy %s commit=%s ===\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$COMMIT_SHA"
  printf 'free_kib=%s free_gib=%s\n' "$FREE_KIB" "$FREE_GIB"
} >"$LOG_FILE"

if ! validate_required_files >>"$LOG_FILE" 2>&1; then
  report_and_exit "FAIL" 1
fi

if ! validate_caddyfile_static >>"$LOG_FILE" 2>&1; then
  report_and_exit "FAIL" 1
fi

if [ "$FREE_KIB" -lt "$MIN_FREE_KIB" ]; then
  printf 'ERROR free disk %s GiB is below 30 GiB minimum\n' "$FREE_GIB" >>"$LOG_FILE"
  report_and_exit "FAIL" 1
fi

if [ "$COMPOSE_STATUS" != "available" ]; then
  printf 'ERROR docker compose is not available\n' >>"$LOG_FILE"
  report_and_exit "FAIL" 1
fi

if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
  if ! release_start 2>>"$LOG_FILE"; then report_and_exit "FAIL" 1; fi
else
  if ! "${BUILD_CMD[@]}" >>"$LOG_FILE" 2>&1; then
    printf 'ERROR docker compose build failed\n' >>"$LOG_FILE"
    report_and_exit "FAIL" 1
  fi

  RAW_IMAGE_ID=$(docker image inspect "$IMAGE_TAG" --format '{{.Id}}' 2>>"$LOG_FILE" || true)
  if [ -n "$RAW_IMAGE_ID" ]; then
    IMAGE_ID=$(printf '%s' "$RAW_IMAGE_ID" | sed 's/^sha256://' | cut -c1-12)
  fi

  if ! "${UP_CMD[@]}" >>"$LOG_FILE" 2>&1; then
    printf 'ERROR docker compose up failed\n' >>"$LOG_FILE"
    report_and_exit "FAIL" 1
  fi
fi

HEALTHY=0
i=0
while [ "$i" -lt "$WAIT_SECONDS" ]; do
  if "$HEALTH_SCRIPT" >>"$LOG_FILE" 2>&1; then
    HEALTHY=1
    break
  fi
  i=$((i + 1))
  sleep 1
done

BASE_URL="http://127.0.0.1:${WEB_PORT}"
API_DIRECT_URL="http://127.0.0.1:${API_PORT}"

# Check 1: /healthz returns 200 with ok
if [ "$HEALTHY" -eq 1 ]; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 1/7 PASS /healthz\n' >>"$LOG_FILE"
else
  printf 'check 1/7 FAIL /healthz\n' >>"$LOG_FILE"
fi

# Check 2: / returns 200 app shell with Cache-Control: no-cache
ROOT_RAW=$(curl -sS -D - --max-time 5 "${BASE_URL}/" 2>>"$LOG_FILE" || true)
ROOT_STATUS=$(printf '%s' "$ROOT_RAW" | awk 'NR==1 {print $2}')
ROOT_CC=$(printf '%s' "$ROOT_RAW" | awk -F': ' 'tolower($1)=="cache-control" {gsub("\r","",$2); print tolower($2); exit}')
if [ "$ROOT_STATUS" = "200" ] && printf '%s' "$ROOT_RAW" | grep -q '<div id="root">' && printf '%s' "$ROOT_CC" | grep -q 'no-cache'; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 2/7 PASS root shell + no-cache\n' >>"$LOG_FILE"
else
  printf 'check 2/7 FAIL root status=%s cc=%s\n' "$ROOT_STATUS" "$ROOT_CC" >>"$LOG_FILE"
fi

# Check 3: Deep app route returns 200 app shell with Cache-Control: no-cache
DEEP_RAW=$(curl -sS -D - --max-time 5 "${BASE_URL}/settings" 2>>"$LOG_FILE" || true)
DEEP_STATUS=$(printf '%s' "$DEEP_RAW" | awk 'NR==1 {print $2}')
DEEP_CC=$(printf '%s' "$DEEP_RAW" | awk -F': ' 'tolower($1)=="cache-control" {gsub("\r","",$2); print tolower($2); exit}')
if [ "$DEEP_STATUS" = "200" ] && printf '%s' "$DEEP_RAW" | grep -q '<div id="root">' && printf '%s' "$DEEP_CC" | grep -q 'no-cache'; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 3/7 PASS deep route shell + no-cache\n' >>"$LOG_FILE"
else
  printf 'check 3/7 FAIL deep status=%s cc=%s\n' "$DEEP_STATUS" "$DEEP_CC" >>"$LOG_FILE"
fi

# Check 4: Hashed asset returns 200 with immutable cache header
ASSET_PATH=$(printf '%s' "$ROOT_RAW" | grep -oE '/assets/[^"'\'' <>]+' | head -n 1 || true)
ASSET_STATUS=""
ASSET_CC=""
if [ -n "$ASSET_PATH" ]; then
  ASSET_HDR=$(curl -sS -I --max-time 5 "${BASE_URL}${ASSET_PATH}" 2>>"$LOG_FILE" || true)
  ASSET_STATUS=$(printf '%s' "$ASSET_HDR" | awk 'NR==1 {print $2}')
  ASSET_CC=$(printf '%s' "$ASSET_HDR" | awk -F': ' 'tolower($1)=="cache-control" {gsub("\r","",$2); print tolower($2); exit}')
fi
if [ "$ASSET_STATUS" = "200" ] && printf '%s' "$ASSET_CC" | grep -q 'immutable'; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 4/7 PASS asset %s immutable\n' "$ASSET_PATH" >>"$LOG_FILE"
else
  printf 'check 4/7 FAIL asset=%s status=%s cc=%s\n' "$ASSET_PATH" "$ASSET_STATUS" "$ASSET_CC" >>"$LOG_FILE"
fi

# Check 5: Security headers from apps/web/public/_headers are present
SEC_OK=1
for hdr in \
  'content-security-policy:' \
  'x-content-type-options:' \
  'referrer-policy:' \
  'permissions-policy:' \
  'cross-origin-opener-policy:'
do
  if ! printf '%s' "$ROOT_RAW" | grep -qiE "^${hdr}"; then
    SEC_OK=0
    printf 'check 5/7 missing header %s\n' "$hdr" >>"$LOG_FILE"
  fi
done
if [ "$SEC_OK" -eq 1 ]; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 5/7 PASS security headers\n' >>"$LOG_FILE"
else
  printf 'check 5/7 FAIL security headers\n' >>"$LOG_FILE"
fi

# Check 6: API read path via proxy matches direct 127.0.0.1:27461 (status + body hash)
DIRECT_RESP=$(curl -sS --max-time 5 -w $'\n%{http_code}' "${API_DIRECT_URL}/v1/health" 2>>"$LOG_FILE" || true)
PROXY_RESP=$(curl -sS --max-time 5 -w $'\n%{http_code}' "${BASE_URL}/v1/health" 2>>"$LOG_FILE" || true)
DIRECT_CODE="${DIRECT_RESP##*$'\n'}"
PROXY_CODE="${PROXY_RESP##*$'\n'}"
DIRECT_BODY="${DIRECT_RESP%$'\n'*}"
PROXY_BODY="${PROXY_RESP%$'\n'*}"
DIRECT_HASH=$(printf '%s' "$DIRECT_BODY" | sha256sum | awk '{print $1}')
PROXY_HASH=$(printf '%s' "$PROXY_BODY" | sha256sum | awk '{print $1}')
if [ "$DIRECT_CODE" = "200" ] && [ "$PROXY_CODE" = "200" ] && [ "$DIRECT_HASH" = "$PROXY_HASH" ]; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 6/7 PASS api proxy /v1/health hash=%s\n' "$PROXY_HASH" >>"$LOG_FILE"
else
  printf 'check 6/7 FAIL api proxy direct=%s(%s) proxy=%s(%s)\n' "$DIRECT_CODE" "$DIRECT_HASH" "$PROXY_CODE" "$PROXY_HASH" >>"$LOG_FILE"
fi

# Check 7: Non-app missing static path returns 404 (not index.html)
MISS_STATUS=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${BASE_URL}/assets/nonexistent.js" 2>>"$LOG_FILE" || true)
if [ "$MISS_STATUS" = "404" ]; then
  PASSED_CHECKS=$((PASSED_CHECKS + 1))
  printf 'check 7/7 PASS missing asset 404\n' >>"$LOG_FILE"
else
  printf 'check 7/7 FAIL missing asset status=%s\n' "$MISS_STATUS" >>"$LOG_FILE"
fi

if [ "${#RELEASE_ARGS[@]}" -gt 0 ] && ! release_running 2>>"$LOG_FILE"; then
  report_and_exit "FAIL" 1
fi
if [ "$PASSED_CHECKS" -eq "$TOTAL_CHECKS" ]; then
  report_and_exit "PASS" 0
else
  report_and_exit "FAIL" 1
fi
