#!/usr/bin/env bash
# OpenSquadron web health probe.
#
# Checks local http://127.0.0.1:27462/healthz and, when one or more HTTPS hosts
# or URLs are supplied as positional arguments, probes each HTTPS /healthz
# endpoint as well. When CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are set
# in the environment, sends CF-Access-Client-Id and CF-Access-Client-Secret on
# HTTPS requests via curl stdin config (never on the command line or in output).
#
# Always prints exactly one line beginning with PASS or FAIL and exits 0 or 1.

set -euo pipefail

LOCAL_URL="${OPENSQUADRON_WEB_HEALTH_URL:-http://127.0.0.1:27462/healthz}"
LOCAL_SOCKET="${OPENSQUADRON_WEB_LOCAL_SOCKET:-}"
REMOTE_SOCKET="${OPENSQUADRON_WEB_REMOTE_SOCKET:-}"
CACERT="${OPENSQUADRON_WEB_HEALTH_CACERT:-}"
DOH_URL="${OPENSQUADRON_DOH_URL:-}"
TIMEOUT="${OPENSQUADRON_WEB_HEALTH_TIMEOUT:-10}"
SKIP_LOCAL=0
REMOTE_TARGETS=()

usage() {
  printf 'FAIL usage=health.sh_[--skip-local]_[--timeout_SEC]_[--doh_URL]_[https-host_...]\n'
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
          printf '%shealthz' "$raw"
          ;;
        */*)
          printf '%s' "$raw"
          ;;
        *)
          printf '%s/healthz' "$raw"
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
          printf 'https://%s/healthz' "$host"
          ;;
      esac
      ;;
  esac
}

PROBE_DETAIL=""

probe_endpoint() {
  local kind="$1"
  local url="$2"
  local -a args=(
    -sS
    --max-time "$TIMEOUT"
    --connect-timeout "$TIMEOUT"
    -H "Accept: text/plain"
    -w $'\n%{http_code}'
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
  local body=""
  if [ "$response" != "$code" ]; then
    body="${response%$'\n'*}"
  fi

  if [ "$code" != "200" ]; then
    if [ "$code" = "302" ] || [ "$code" = "403" ]; then
      PROBE_DETAIL="${code}_access_or_auth"
    else
      PROBE_DETAIL="http_${code}"
    fi
    return 1
  fi

  local trimmed
  trimmed=$(printf '%s' "$body" | tr -d '\r\n[:space:]')
  if [ "$trimmed" != "ok" ]; then
    PROBE_DETAIL="200_invalid_healthz"
    return 1
  fi

  PROBE_DETAIL="200"
  return 0
}

OVERALL="PASS"
SUMMARY=()

if [ "$SKIP_LOCAL" -eq 0 ]; then
  if probe_endpoint "local" "$LOCAL_URL"; then
    SUMMARY+=("local=${PROBE_DETAIL}")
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
  printf 'PASS %s\n' "${SUMMARY[*]}"
  exit 0
else
  printf 'FAIL %s\n' "${SUMMARY[*]}"
  exit 1
fi
