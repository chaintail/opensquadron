#!/usr/bin/env bash
# Box half of the Cut 1 web integration runner. Executed on run-box by ops/run-box/web-int.sh:
#
#   bash ~/opensquadron-ci/web-int-<name>/src/apps/web/integration/cut1/remote.sh \
#     run <name> <log> <out_dir> [driver args ...]
#
# Environment forwarding (no disk files, no argv/cmdline exposure):
# - Reads NUL-delimited KEY\0VALUE\0 pairs from stdin (FD 0) into a shell associative array,
#   filtering strictly against the fixed allow-list.
# - Runs npm ci and Playwright Chromium install WITHOUT exporting secrets into their environments.
# - Exports allow-listed variables ONLY inside the single subshell that execs node driver.ts.
# - Everything goes to <log>; stdout emits exactly one line:
#     RESULT status=PASS|FAIL mode=<m> run=<n> steps=<a>/<b> signatures=<n>
set -uo pipefail

MODE="$1"; NAME="$2"; LOG="$3"; OUT_DIR="$4"; shift 4
DRIVER_ARGS=("$@")

ALLOWLIST=(
  CF_ACCESS_CLIENT_ID
  CF_ACCESS_CLIENT_SECRET
  OSQ_BASE_URL
  OSQ_MULTISIG
  OSQ_RPC_PRIMARY
  OSQ_RPC_SECONDARY
  OSQ_MEMBER1_PUBKEY
  OSQ_MEMBER2_PUBKEY
  OSQ_MEMBER1_KEY_FILE
  OSQ_MEMBER2_KEY_FILE
  OSQ_RENT_PAYER_KEY_FILE
  OSQ_INT_TIMEOUT
  OSQ_WEB_CPUS
  OSQ_LOCK_WAIT
  OSQ_MIN_FREE_GIB
)

is_allowed_var() {
  local needle="$1" k
  for k in "${ALLOWLIST[@]}"; do
    [ "$k" = "$needle" ] && return 0
  done
  return 1
}

declare -A FWD_ENV=()
read_forwarded_env() {
  local k v
  while IFS= read -r -d '' k && IFS= read -r -d '' v; do
    if is_allowed_var "$k"; then
      FWD_ENV["$k"]="$v"
    fi
  done
}

emit_forwarded_env() {
  local k
  for k in "${ALLOWLIST[@]}"; do
    if [ "${FWD_ENV[$k]+set}" = set ]; then
      printf '%s\0%s\0' "$k" "${FWD_ENV[$k]}"
    fi
  done
}

# Drain stdin immediately so secrets live strictly in shell memory and stdin closes cleanly.
read_forwarded_env
exec </dev/null

CI="$HOME/opensquadron-ci"
ROOT="$CI/web-int-$NAME"
SRC="$ROOT/src"
JOURNALS="$ROOT/journals"
LOCKS="$CI/locks"
NPM_CACHE="$CI/npm-cache"
CPUS="${FWD_ENV[OSQ_WEB_CPUS]:-6}"
LOCK_WAIT="${FWD_ENV[OSQ_LOCK_WAIT]:-1800}"
MIN_FREE_GIB="${FWD_ENV[OSQ_MIN_FREE_GIB]:-20}"
TIMEOUT="${FWD_ENV[OSQ_INT_TIMEOUT]:-1200}"

say() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOG"; }
result() {
  say "result status=$1 mode=$2 run=$3 steps=$4 signatures=$5"
  echo "RESULT status=$1 mode=$2 run=$3 steps=$4 signatures=$5"
  exit 0
}

# Extract --mode value for fallback reporting if the driver stops early.
REQ_MODE="unknown"
for (( idx=0; idx<${#DRIVER_ARGS[@]}; idx++ )); do
  if [ "${DRIVER_ARGS[$idx]}" = "--mode" ] && [ $(( idx + 1 )) -lt ${#DRIVER_ARGS[@]} ]; then
    REQ_MODE="${DRIVER_ARGS[$(( idx + 1 ))]}"
    break
  fi
done

if [ "$MODE" = run ]; then
  mkdir -p "$(dirname "$LOG")" "$OUT_DIR" "$JOURNALS" "$LOCKS"
  : >"$LOG"
  fwd_names=""
  for k in "${ALLOWLIST[@]}"; do
    if [ "${FWD_ENV[$k]+set}" = set ]; then
      fwd_names+="${fwd_names:+ }$k"
    fi
  done
  say "web-int $NAME on $(hostname) as $(id -un); mode=$REQ_MODE; forwarded_keys=${fwd_names:-none}"

  free_gib=$(df -P -BG "$CI" | awk 'NR==2 {sub("G","",$4); print $4}')
  say "free disk under $CI: ${free_gib} GiB (minimum ${MIN_FREE_GIB})"
  [ "${free_gib:-0}" -ge "$MIN_FREE_GIB" ] || {
    say "STOP: less than ${MIN_FREE_GIB} GiB free"
    result FAIL "$REQ_MODE" 0 0/0 0
  }

  t0=$(date +%s)
  exec {lfd}>>"$LOCKS/web-int.lock"
  say "waiting for web-int lock (up to ${LOCK_WAIT}s)"
  if ! flock -w "$LOCK_WAIT" "$lfd"; then
    say "STOP: web-int lock busy after ${LOCK_WAIT}s"
    result FAIL "$REQ_MODE" 0 0/0 0
  fi
  say "web-int lock acquired after $(( $(date +%s) - t0 ))s"

  cap=()
  if systemd-run --user --scope --quiet -p "CPUQuota=$(( CPUS * 100 ))%" true >/dev/null 2>&1; then
    cap=(systemd-run --user --scope --quiet -p "CPUQuota=$(( CPUS * 100 ))%" --)
    say "cpu cap: systemd user scope CPUQuota=$(( CPUS * 100 ))%"
  else
    say "cpu cap: no systemd user scope; nice only"
  fi

  emit_forwarded_env | "${cap[@]}" nice -n 10 bash "$0" inner "$NAME" "$LOG" "$OUT_DIR" "${DRIVER_ARGS[@]}"
  rc=$?
  [ "$rc" -eq 0 ] || say "inner exit $rc"
  exit "$rc"
fi

[ "$MODE" = inner ] || { echo "mode must be run" >&2; exit 2; }
cd "$SRC" || result FAIL "$REQ_MODE" 0 0/0 0
# Keep TMPDIR short (/tmp) so Chromium's SingletonSocket stays well below Linux's 107-byte sun_path limit.
export TMPDIR="${TMPDIR:-/tmp}"

trap 'pkill -KILL -P $$ 2>/dev/null' EXIT

# 1. Node and dependencies (NO forwarded secrets in environment).
node_v=$(node --version 2>/dev/null)
say "node $node_v, npm $(npm --version 2>/dev/null)"
case "$node_v" in
  v24.*) ;;
  *) say "STOP: Node 24 required (got ${node_v:-missing})"; result FAIL "$REQ_MODE" 0 0/0 0 ;;
esac

say "step npm ci (cache $NPM_CACHE)"
t=$(date +%s)
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund --loglevel=warn >>"$LOG" 2>&1 \
  || { say "STOP: npm ci failed"; result FAIL "$REQ_MODE" 0 0/0 0; }
say "npm ci done in $(( $(date +%s) - t ))s"

# 2. Locked Playwright Chromium (NO forwarded secrets in environment).
PW="$SRC/node_modules/.bin/playwright"
"$PW" install chromium >>"$LOG" 2>&1 || { say "STOP: playwright install chromium failed"; result FAIL "$REQ_MODE" 0 0/0 0; }
CHROME=$(node -e 'import("playwright-core").then(m => console.log(m.chromium.executablePath()))' 2>>"$LOG")
[ -x "$CHROME" ] || { say "STOP: no Chromium at '$CHROME'"; result FAIL "$REQ_MODE" 0 0/0 0; }
say "playwright $("$PW" --version 2>/dev/null); chromium $("$CHROME" --version 2>/dev/null)"

# Resolve any relative --journal path into $JOURNALS (outside $SRC so rsync --delete never wipes it).
RESOLVED_ARGS=()
for (( idx=0; idx<${#DRIVER_ARGS[@]}; idx++ )); do
  arg="${DRIVER_ARGS[$idx]}"
  if [ "$arg" = "--journal" ] && [ $(( idx + 1 )) -lt ${#DRIVER_ARGS[@]} ]; then
    jpath="${DRIVER_ARGS[$(( idx + 1 ))]}"
    case "$jpath" in
      /*) RESOLVED_ARGS+=(--journal "$jpath") ;;
      *)  RESOLVED_ARGS+=(--journal "$JOURNALS/$jpath") ;;
    esac
    idx=$(( idx + 1 ))
  else
    RESOLVED_ARGS+=("$arg")
  fi
done
RESOLVED_ARGS+=(--out-dir "$OUT_DIR")

# 3. Run the Cut 1 driver with allow-listed env vars scoped strictly to this single command.
DRIVER_OUT="$OUT_DIR/driver.stdout"
say "step driver: node apps/web/integration/cut1/driver.ts mode=$REQ_MODE timeout=${TIMEOUT}s"
(
  export CHROME CHROME_PATH="$CHROME"
  for k in "${ALLOWLIST[@]}"; do
    if [ "${FWD_ENV[$k]+set}" = set ]; then
      export "$k=${FWD_ENV[$k]}"
    fi
  done
  exec timeout -k 30 "$TIMEOUT" node "$SRC/apps/web/integration/cut1/driver.ts" "${RESOLVED_ARGS[@]}"
) >"$DRIVER_OUT" 2>>"$LOG"
rc=$?

# Append driver output (already redacted by the driver) to the full log and parse RESULT line.
cat "$DRIVER_OUT" >>"$LOG"
say "driver exit $rc"
[ "$rc" -eq 124 ] && say "STOP: driver timed out after ${TIMEOUT}s"

res_line=$(grep -E '^RESULT ' "$DRIVER_OUT" | tail -n 1 || true)
if [ -z "$res_line" ]; then
  result FAIL "$REQ_MODE" 0 0/0 0
fi

st=$(printf '%s' "$res_line" | sed -n 's/.* status=\([^ ]*\).*/\1/p')
md=$(printf '%s' "$res_line" | sed -n 's/.* mode=\([^ ]*\).*/\1/p')
rn=$(printf '%s' "$res_line" | sed -n 's/.* run=\([^ ]*\).*/\1/p')
sp=$(printf '%s' "$res_line" | sed -n 's/.* steps=\([^ ]*\).*/\1/p')
sg=$(printf '%s' "$res_line" | sed -n 's/.* signatures=\([^ ]*\).*/\1/p')

[ "$rc" -eq 0 ] && [ "$st" = PASS ] && result PASS "${md:-$REQ_MODE}" "${rn:-0}" "${sp:-0/0}" "${sg:-0}"
result FAIL "${md:-$REQ_MODE}" "${rn:-0}" "${sp:-0/0}" "${sg:-0}"
