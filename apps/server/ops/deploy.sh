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
LEGACY_VOLUME="ops_opensquadron-state"
NEW_VOLUME="opensquadron-server_opensquadron-state"
MIGRATION_IMAGE="opensquadron-server:local"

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

volume_status() {
  local vol="$1"
  local out="" rc=0
  out=$(docker volume inspect -f '{{.Name}}' "$vol" 2>&1) || rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ "$out" = "$vol" ]; then
      printf 'exists'
    else
      printf 'absent'
    fi
    return 0
  fi
  case "$(printf '%s' "$out" | tr '[:upper:]' '[:lower:]')" in
    *"no such volume"*|*"not found"*)
      printf 'absent'
      ;;
    *)
      printf 'error'
      ;;
  esac
}

existing_container_project() {
  if docker container inspect opensquadron-server >/dev/null 2>&1; then
    docker container inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' opensquadron-server 2>/dev/null || true
  fi
}

measure_dir_stats() {
  local dir="$1"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      let files = 0, bytes = 0;
      function walk(d) {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else { files++; bytes += fs.lstatSync(full).size; }
        }
      }
      walk(process.argv[1]);
      console.log(files + " " + bytes);
    ' "$dir"
    return 0
  fi
  return 1
}

measure_volume_readonly() {
  local vol="$1"
  local mp=""
  mp=$(docker volume inspect -f '{{.Mountpoint}}' "$vol" 2>/dev/null || true)
  if [ -n "$mp" ] && [ -d "$mp" ] && [ -r "$mp" ]; then
    local stats=""
    if stats=$(measure_dir_stats "$mp" 2>/dev/null); then
      printf '%s\n' "$stats"
      return 0
    fi
  fi
  local df_out=""
  if df_out=$(docker system df -v 2>/dev/null) && command -v node >/dev/null 2>&1; then
    local parsed=""
    if parsed=$(node -e '
      const vol = process.argv[1];
      const text = process.argv[2];
      const units = { b: 1, kb: 1000, kib: 1024, mb: 1e6, mib: 1048576, gb: 1e9, gib: 1073741824, tb: 1e12, tib: 1099511627776 };
      for (const line of text.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 3 && parts[0] === vol) {
          const raw = parts[parts.length - 1];
          const m = /^([0-9]+(?:\.[0-9]+)?)([A-Za-z]+)$/.exec(raw);
          if (!m) process.exit(1);
          const mult = units[m[2].toLowerCase()];
          if (!mult) process.exit(1);
          const bytes = Math.round(Number(m[1]) * mult);
          console.log((bytes > 0 ? 1 : 0) + " " + bytes);
          process.exit(0);
        }
      }
      process.exit(1);
    ' "$vol" "$df_out" 2>/dev/null); then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi
  printf 'unknown unknown\n'
}

measure_volume_container() {
  local vol="$1"
  local out=""
  out=$(docker run --rm=true --user 0:0 --entrypoint node \
    -v "${vol}:/data:ro" \
    "$MIGRATION_IMAGE" \
    -e 'const fs=require("node:fs"),p=require("node:path");let f=0,b=0;function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const x=p.join(d,e.name);if(e.isDirectory())w(x);else{f++;b+=fs.lstatSync(x).size;}}}w("/data");console.log(f+" "+b);') || return 1
  local files="" bytes=""
  read -r files bytes <<<"$out"
  case "$files" in ''|*[!0-9]*) return 1 ;; esac
  case "$bytes" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s %s\n' "$files" "$bytes"
}

MIGRATION_DECISION="skipped"
MIGRATION_REASON="no_legacy_volume"
MIGRATION_FILES="0"
MIGRATION_BYTES="0"

decide_state_migration() {
  local mode="$1"
  local legacy_st="$2"
  local new_st="$3"
  local new_files="$4"
  local new_bytes="$5"
  local existing_proj="$6"
  local legacy_files="$7"
  local legacy_bytes="$8"

  if [ "$legacy_st" = "error" ] || [ "$new_st" = "error" ]; then
    if [ "$mode" = "check" ]; then
      MIGRATION_DECISION="skipped"
      MIGRATION_REASON="docker_unavailable"
    else
      MIGRATION_DECISION="refused"
      MIGRATION_REASON="docker_inspect_failed"
    fi
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$legacy_st" = "absent" ]; then
    MIGRATION_DECISION="skipped"
    MIGRATION_REASON="no_legacy_volume"
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$new_st" = "absent" ]; then
    MIGRATION_DECISION="copied"
    MIGRATION_REASON="legacy_to_new_volume"
    MIGRATION_FILES="$legacy_files"
    MIGRATION_BYTES="$legacy_bytes"
    return 0
  fi

  if [ "$new_files" = "unknown" ]; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="new_volume_unreadable"
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$new_files" -eq 0 ]; then
    MIGRATION_DECISION="copied"
    MIGRATION_REASON="legacy_to_empty_new_volume"
    MIGRATION_FILES="$legacy_files"
    MIGRATION_BYTES="$legacy_bytes"
    return 0
  fi

  if [ "$existing_proj" = "ops" ]; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="active_ops_with_nonempty_new_volume"
    MIGRATION_FILES="$new_files"
    MIGRATION_BYTES="$new_bytes"
    return 0
  fi

  MIGRATION_DECISION="skipped"
  MIGRATION_REASON="already_migrated"
  MIGRATION_FILES="$new_files"
  MIGRATION_BYTES="$new_bytes"
}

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
  CHECK_LEGACY_STATUS="error"
  CHECK_NEW_STATUS="error"
  CHECK_EXISTING_PROJECT=""
  CHECK_LEGACY_FILES="0"
  CHECK_LEGACY_BYTES="0"
  CHECK_NEW_FILES="0"
  CHECK_NEW_BYTES="0"
  if [ "$DOCKER_STATUS" = "cli_present" ]; then
    CHECK_LEGACY_STATUS=$(volume_status "$LEGACY_VOLUME")
    CHECK_NEW_STATUS=$(volume_status "$NEW_VOLUME")
    CHECK_EXISTING_PROJECT=$(existing_container_project)
    if [ "$CHECK_LEGACY_STATUS" = "exists" ]; then
      read -r l_f l_b <<<"$(measure_volume_readonly "$LEGACY_VOLUME")"
      if [ "$l_f" != "unknown" ] && [ "$l_b" != "unknown" ]; then
        CHECK_LEGACY_FILES="$l_f"
        CHECK_LEGACY_BYTES="$l_b"
      fi
      if [ "$CHECK_NEW_STATUS" = "exists" ]; then
        read -r CHECK_NEW_FILES CHECK_NEW_BYTES <<<"$(measure_volume_readonly "$NEW_VOLUME")"
      fi
    fi
  fi
  decide_state_migration "check" \
    "$CHECK_LEGACY_STATUS" "$CHECK_NEW_STATUS" \
    "$CHECK_NEW_FILES" "$CHECK_NEW_BYTES" \
    "$CHECK_EXISTING_PROJECT" \
    "$CHECK_LEGACY_FILES" "$CHECK_LEGACY_BYTES"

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
  state_volumes:  legacy=$LEGACY_VOLUME ($CHECK_LEGACY_STATUS) new=$NEW_VOLUME ($CHECK_NEW_STATUS)
  state_migration: $MIGRATION_DECISION ($MIGRATION_REASON)
  api_host:       $API_HOST (behind Cloudflare Access until launch)
  legacy_host:    $LEGACY_HOST (from proof/gates/t0.json)
  web_origin:     https://$APP_HOST (expected SIWS_ORIGIN)
  mcp_host:       $MCP_HOST (mounted in server core at /mcp and /.well-known/oauth-*)
  tunnel_id:      $TUNNEL_ID
  tunnel_config:  $TUNNEL_CONFIG

STATE-MIGRATION $MIGRATION_DECISION files=$MIGRATION_FILES bytes=$MIGRATION_BYTES

Planned container steps (executed only with --apply):
  1. Require $ENV_FILE to be a private regular file (mode 0600) with HTTPS SIWS_ORIGIN.
  2. Build image from repo root:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${BUILD_CMD[*]}
  3. If container opensquadron-server exists under another Compose project (for example "ops"), stop and remove it by fixed name before Compose up:
       docker stop opensquadron-server && docker rm opensquadron-server
  4. Migrate persistent state volume ($LEGACY_VOLUME -> $NEW_VOLUME) if legacy exists and new is absent or empty, preserving owner/modes via throwaway container, verifying exact file count and total bytes, and never deleting $LEGACY_VOLUME.
  5. Start container under Compose project $PROJECT_NAME published only on host loopback 127.0.0.1:27461:
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${UP_CMD[*]}
  6. Verify local health (timeout ${WAIT_SECONDS}s):
       $HEALTH_SCRIPT
  7. Verify public hosts:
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

# Decide and run state volume migration (ops_opensquadron-state -> opensquadron-server_opensquadron-state)
# before removing/starting containers so SQLite and sealed keys are copied cleanly and verified.
APPLY_LEGACY_STATUS=$(volume_status "$LEGACY_VOLUME")
APPLY_NEW_STATUS=$(volume_status "$NEW_VOLUME")
EXISTING_PROJECT=$(existing_container_project)
APPLY_NEW_FILES="0"
APPLY_NEW_BYTES="0"
if [ "$APPLY_LEGACY_STATUS" = "exists" ] && [ "$APPLY_NEW_STATUS" = "exists" ]; then
  if ! read -r APPLY_NEW_FILES APPLY_NEW_BYTES <<<"$(measure_volume_container "$NEW_VOLUME")"; then
    APPLY_NEW_FILES="unknown"
    APPLY_NEW_BYTES="unknown"
  fi
fi

decide_state_migration "apply" \
  "$APPLY_LEGACY_STATUS" "$APPLY_NEW_STATUS" \
  "$APPLY_NEW_FILES" "$APPLY_NEW_BYTES" \
  "$EXISTING_PROJECT" \
  "0" "0"

CONTAINER_REMOVED=0
if [ "$MIGRATION_DECISION" = "refused" ]; then
  printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
  printf 'FAIL state migration refused (%s)\n' "$MIGRATION_REASON" >&2
  exit 1
elif [ "$MIGRATION_DECISION" = "copied" ]; then
  # Stop the existing container before copying so SQLite closes cleanly and files stay consistent.
  if docker container inspect opensquadron-server >/dev/null 2>&1; then
    if ! docker stop opensquadron-server >/dev/null 2>&1; then
      printf 'STATE-MIGRATION refused files=0 bytes=0\n'
      printf 'FAIL could not stop existing container opensquadron-server before state migration\n' >&2
      exit 1
    fi
    if [ "$EXISTING_PROJECT" != "opensquadron-server" ]; then
      printf 'Removing container opensquadron-server from previous Compose project (%s)\n' "${EXISTING_PROJECT:-none}"
      docker rm opensquadron-server >/dev/null
      CONTAINER_REMOVED=1
    fi
  fi
  if [ "$APPLY_NEW_STATUS" = "absent" ]; then
    docker volume create "$NEW_VOLUME" >/dev/null
  fi
  SRC_FILES=""
  SRC_BYTES=""
  if ! read -r SRC_FILES SRC_BYTES <<<"$(measure_volume_container "$LEGACY_VOLUME")"; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL could not measure legacy volume %s\n' "$LEGACY_VOLUME" >&2
    exit 1
  fi
  if ! docker run --rm=true --user 0:0 --entrypoint sh \
    -v "${LEGACY_VOLUME}:/from:ro" \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -c 'cp -a /from/. /to/'; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL copying state from %s to %s failed\n' "$LEGACY_VOLUME" "$NEW_VOLUME" >&2
    exit 1
  fi
  DST_FILES=""
  DST_BYTES=""
  if ! read -r DST_FILES DST_BYTES <<<"$(measure_volume_container "$NEW_VOLUME")"; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL could not verify destination volume %s\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  if [ "$SRC_FILES" != "$DST_FILES" ] || [ "$SRC_BYTES" != "$DST_BYTES" ]; then
    printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "$DST_FILES" "$DST_BYTES"
    printf 'FAIL state migration verification mismatch: legacy files=%s bytes=%s, new files=%s bytes=%s\n' \
      "$SRC_FILES" "$SRC_BYTES" "$DST_FILES" "$DST_BYTES" >&2
    exit 1
  fi
  printf 'STATE-MIGRATION copied files=%s bytes=%s\n' "$DST_FILES" "$DST_BYTES"
else
  printf 'STATE-MIGRATION skipped files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
fi

# Remove a container left under an older Compose project name (such as "ops")
# using the fixed container name so Compose project opensquadron-server can take over cleanly.
if [ "$CONTAINER_REMOVED" -eq 0 ] && docker container inspect opensquadron-server >/dev/null 2>&1; then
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
