#!/usr/bin/env bash
# OpenSquadron server health probe.
#
# Checks local http://127.0.0.1:27461/v1/health and, when one or more HTTPS hosts
# or URLs are supplied as positional arguments, probes each HTTPS /v1/health
# endpoint as well. When CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are set
# in the environment, sends CF-Access-Client-Id and CF-Access-Client-Secret on
# HTTPS requests via curl stdin config (never on the command line or in output).
#
# Always prints exactly one line beginning with PASS or FAIL and exits 0 or 1.

set -euo pipefail

LOCAL_URL="${OPENSQUADRON_LOCAL_HEALTH_URL:-http://127.0.0.1:27461/v1/health}"
LOCAL_SOCKET="${OPENSQUADRON_LOCAL_SOCKET:-}"
REMOTE_SOCKET="${OPENSQUADRON_REMOTE_SOCKET:-}"
CACERT="${OPENSQUADRON_HEALTH_CACERT:-}"
DOH_URL="${OPENSQUADRON_DOH_URL:-}"
TIMEOUT="${OPENSQUADRON_HEALTH_TIMEOUT:-10}"
SKIP_LOCAL=0
ALLOW_ACCESS_REDIRECT=0
REMOTE_TARGETS=()

usage() {
  printf 'FAIL usage=health.sh_[--skip-local]_[--allow-access-redirect]_[--timeout_SEC]_[--doh_URL]_[https-host_...]\n'
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local-url)
      [ "$#" -ge 2 ] || usage
      LOCAL_URL="$2"
      shift 2
      ;;
    --local-socket)
      [ "$#" -ge 2 ] || usage
      LOCAL_SOCKET="$2"
      shift 2
      ;;
    --remote-socket)
      [ "$#" -ge 2 ] || usage
      REMOTE_SOCKET="$2"
      shift 2
      ;;
    --cacert)
      [ "$#" -ge 2 ] || usage
      CACERT="$2"
      shift 2
      ;;
    --doh)
      [ "$#" -ge 2 ] || usage
      DOH_URL="$2"
      shift 2
      ;;
    --timeout)
      [ "$#" -ge 2 ] || usage
      TIMEOUT="$2"
      shift 2
      ;;
    --skip-local)
      SKIP_LOCAL=1
      shift
      ;;
    --allow-access-redirect)
      ALLOW_ACCESS_REDIRECT=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        REMOTE_TARGETS+=("$1")
        shift
      done
      ;;
    -*)
      usage
      ;;
    *)
      REMOTE_TARGETS+=("$1")
      shift
      ;;
  esac
done

case "$TIMEOUT" in
  ''|*[!0-9]*)
    printf 'FAIL invalid_timeout\n'
    exit 1
    ;;
esac

if [ "$TIMEOUT" -lt 1 ]; then
  printf 'FAIL invalid_timeout\n'
  exit 1
fi

CF_ID="${CF_ACCESS_CLIENT_ID:-}"
CF_SECRET="${CF_ACCESS_CLIENT_SECRET:-}"
HAS_ACCESS_HEADERS=0

if [ -n "$CF_ID" ] && [ -n "$CF_SECRET" ]; then
  HAS_ACCESS_HEADERS=1
elif [ -n "$CF_ID" ] || [ -n "$CF_SECRET" ]; then
  printf 'FAIL access_headers=incomplete\n'
  exit 1
fi

if [ "$HAS_ACCESS_HEADERS" -eq 1 ]; then
  case "$CF_ID$CF_SECRET" in
    *$'\n'*|*$'\r'*|*'"'*|*\\*)
      printf 'FAIL access_headers=invalid_characters\n'
      exit 1
      ;;
  esac
fi

normalize_https_target() {
  local raw="$1"
  case "$raw" in
    https://*)
      local rest="${raw#https://}"
      if [ -z "$rest" ]; then
        return 1
      fi
      case "$rest" in
        */)
          printf '%sv1/health' "$raw"
          ;;
        */*)
          printf '%s' "$raw"
          ;;
        *)
          printf '%s/v1/health' "$raw"
          ;;
      esac
      ;;
    http://*|*://*)
      return 1
      ;;
    *)
      local host="${raw%/}"
      if [ -z "$host" ]; then
        return 1
      fi
      case "$host" in
        */*)
          printf 'https://%s' "$host"
          ;;
        *)
          printf 'https://%s/v1/health' "$host"
          ;;
      esac
      ;;
  esac
}

validate_health_json() {
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const raw = fs.readFileSync(0, "utf8");
      try {
        const body = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body)) process.exit(1);
        if (typeof body.version !== "string" || body.version.length === 0) process.exit(1);
        if (body.slot !== null && (!Number.isInteger(body.slot) || body.slot < 0)) process.exit(1);
        if (!Array.isArray(body.providers)) process.exit(1);
        for (const p of body.providers) {
          if (!p || typeof p !== "object" || typeof p.id !== "string" || typeof p.kind !== "string" || typeof p.ok !== "boolean") {
            process.exit(1);
          }
        }
        process.stdout.write(body.version.replace(/[^A-Za-z0-9._-]/g, ""));
      } catch {
        process.exit(1);
      }
    '
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, re, sys
try:
    body = json.load(sys.stdin)
    assert isinstance(body, dict)
    assert isinstance(body.get("version"), str) and body["version"]
    slot = body.get("slot")
    assert slot is None or (isinstance(slot, int) and not isinstance(slot, bool) and slot >= 0)
    providers = body.get("providers")
    assert isinstance(providers, list)
    for p in providers:
        assert isinstance(p, dict) and isinstance(p.get("id"), str) and isinstance(p.get("kind"), str) and isinstance(p.get("ok"), bool)
    sys.stdout.write(re.sub(r"[^A-Za-z0-9._-]", "", body["version"]))
except Exception:
    sys.exit(1)
'
  else
    return 2
  fi
}

is_access_login_redirect() {
  local target="$1"
  case "$target" in
    https://*.cloudflareaccess.com/cdn-cgi/access/login*|https://*/cdn-cgi/access/login*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

PROBE_DETAIL=""
PROBE_VERSION=""

probe_endpoint() {
  local kind="$1"
  local url="$2"
  local -a args=(
    -sS
    --max-time "$TIMEOUT"
    --connect-timeout "$TIMEOUT"
    -H "Accept: application/json"
    -w $'\n%{redirect_url}\n%{http_code}'
  )

  if [ "$kind" = "local" ]; then
    if [ -n "$LOCAL_SOCKET" ]; then
      args+=(--unix-socket "$LOCAL_SOCKET")
    fi
  else
    args+=(--proto "=https" --proto-redir "=https")
    if [ -n "$REMOTE_SOCKET" ]; then
      args+=(--unix-socket "$REMOTE_SOCKET")
    fi
    if [ -n "$CACERT" ]; then
      args+=(--cacert "$CACERT")
    fi
    if [ -n "$DOH_URL" ]; then
      args+=(--doh-url "$DOH_URL")
    fi
  fi

  local response=""
  local rc=0
  if [ "$kind" = "remote" ] && [ "$HAS_ACCESS_HEADERS" -eq 1 ]; then
    args+=(-K -)
    response=$(
      printf 'header = "CF-Access-Client-Id: %s"\nheader = "CF-Access-Client-Secret: %s"\n' \
        "$CF_ID" "$CF_SECRET" | curl "${args[@]}" "$url" 2>/dev/null
    ) || rc=$?
  else
    response=$(curl "${args[@]}" "$url" 2>/dev/null) || rc=$?
  fi

  if [ "$rc" -ne 0 ]; then
    PROBE_DETAIL="curl_exit_${rc}"
    return 1
  fi

  local code="${response##*$'\n'}"
  local without_code=""
  if [ "$response" != "$code" ]; then
    without_code="${response%$'\n'*}"
  fi
  local redirect_url="${without_code##*$'\n'}"
  local body=""
  if [ "$without_code" != "$redirect_url" ]; then
    body="${without_code%$'\n'*}"
  fi

  if [ "$code" != "200" ]; then
    if [ "$kind" = "remote" ] && [ "$ALLOW_ACCESS_REDIRECT" -eq 1 ] && [ "$HAS_ACCESS_HEADERS" -eq 0 ] \
      && { [ "$code" = "302" ] || [ "$code" = "301" ] || [ "$code" = "303" ] || [ "$code" = "307" ] || [ "$code" = "308" ]; } \
      && is_access_login_redirect "$redirect_url"; then
      PROBE_DETAIL="protected_not_checked"
      PROBE_VERSION=""
      return 0
    fi
    if [ "$code" = "302" ] || [ "$code" = "403" ]; then
      PROBE_DETAIL="${code}_access_or_auth"
    else
      PROBE_DETAIL="http_${code}"
    fi
    return 1
  fi

  local version=""
  if ! version=$(printf '%s' "$body" | validate_health_json); then
    PROBE_DETAIL="200_invalid_health_json"
    return 1
  fi

  PROBE_DETAIL="200"
  PROBE_VERSION="$version"
  return 0
}

OVERALL="PASS"
SUMMARY=()
LAST_VERSION=""

if [ "$SKIP_LOCAL" -eq 0 ]; then
  if probe_endpoint "local" "$LOCAL_URL"; then
    SUMMARY+=("local=${PROBE_DETAIL}")
    LAST_VERSION="$PROBE_VERSION"
  else
    OVERALL="FAIL"
    SUMMARY+=("local=${PROBE_DETAIL}")
  fi
fi

for target in "${REMOTE_TARGETS[@]}"; do
  if ! normalized=$(normalize_https_target "$target"); then
    OVERALL="FAIL"
    SUMMARY+=("${target}=invalid_https_target")
    continue
  fi
  if probe_endpoint "remote" "$normalized"; then
    SUMMARY+=("${normalized}=${PROBE_DETAIL}")
    if [ -n "$PROBE_VERSION" ]; then
      LAST_VERSION="$PROBE_VERSION"
    fi
  else
    OVERALL="FAIL"
    SUMMARY+=("${normalized}=${PROBE_DETAIL}")
  fi
done

if [ "${#SUMMARY[@]}" -eq 0 ]; then
  printf 'FAIL no_targets\n'
  exit 1
fi

if [ "$OVERALL" = "PASS" ]; then
  if [ -n "$LAST_VERSION" ]; then
    printf 'PASS %s version=%s\n' "${SUMMARY[*]}" "$LAST_VERSION"
  else
    printf 'PASS %s\n' "${SUMMARY[*]}"
  fi
  exit 0
else
  printf 'FAIL %s\n' "${SUMMARY[*]}"
  exit 1
fi
