#!/usr/bin/env bash
# Cut 1 web integration runner on run-box, from do-box: browser suites run on the second machine.
#
#   Usage: ops/run-box/web-int.sh <worktree> <name> [--] --mode <read|dry|live> [driver flags ...]
#
# How environment variables reach run-box safely:
# - Only the fixed ALLOWLIST below is inspected in the caller's environment.
# - `emit_forwarded_env` writes NUL-delimited `KEY\0VALUE\0` records using bash's builtin `printf`
#   directly into the SSH stdin pipe (no file on either machine, no secret in argv or `ps`, and no
#   secret in logs).
# - On run-box, `apps/web/integration/cut1/remote.sh` drains stdin into shell memory, filters again
#   against the same allow-list, runs `npm ci` and Chromium setup without secrets in the environment,
#   and exports the allow-listed variables ONLY into the single `node driver.ts` command.
# - Playwright tracing is disabled in the driver so Access request headers are never saved to traces.
#
# Prints exactly one line:
#   WEB-INT PASS|FAIL mode=<m> run=<n> steps=<a>/<b> signatures=<n> log=<path>
#
# The full log is copied back to <path> and never printed; <path without .log>.out holds the JSON
# report and screenshots; <path>.result holds the single summary line; <path>.first-error holds
# context on FAIL.
# Persistent live journals live under run-box:~/opensquadron-ci/web-int-<name>/journals/ (outside
# src/, so rsync --delete never erases an in-flight journal).
set -uo pipefail

[ $# -ge 4 ] || { sed -n '4,4p' "$0" >&2; exit 2; }
WT=$(cd "$1" 2>/dev/null && pwd) || { echo "no such worktree: $1" >&2; exit 2; }
NAME="$2"; shift 2
[ "${1:-}" = "--" ] && shift
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]*$' || { echo "name must start with a letter or digit (letters, digits, hyphens)" >&2; exit 2; }
[ -f "$WT/apps/web/integration/cut1/driver.ts" ] && [ -f "$WT/apps/web/integration/cut1/remote.sh" ] \
  || { echo "$WT is missing apps/web/integration/cut1/{driver.ts,remote.sh}" >&2; exit 2; }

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

REQ_MODE="unknown"
JOURNAL_ARG=""
for (( i=1; i<=$#; i++ )); do
  arg="${!i}"
  if [ "$arg" = "--mode" ] && [ $(( i + 1 )) -le $# ]; then
    next=$(( i + 1 ))
    REQ_MODE="${!next}"
  elif [ "$arg" = "--journal" ] && [ $(( i + 1 )) -le $# ]; then
    next=$(( i + 1 ))
    JOURNAL_ARG="${!next}"
  fi
done

HOST="${OSQ_RUNBOX_HOST:-run-box}"
SSH_OPTS=(-o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=10)
LOCAL_DIR="${OSQ_GATE_LOG_DIR:-$HOME/claudes-world/tmp/opensquadron-ci}"
MIN_FREE_GIB="${OSQ_MIN_FREE_GIB:-20}"
TS=$(date +%Y%m%d-%H%M%S)
BASE="web-int-$NAME-$TS"
LOCAL_LOG="$LOCAL_DIR/$BASE.log"
LOCAL_OUT="$LOCAL_DIR/$BASE.out"
REMOTE_REL="opensquadron-ci/web-int-$NAME"
REMOTE_LOG_REL="opensquadron-ci/logs/$BASE.log"
REMOTE_OUT_REL="$REMOTE_REL/out-$TS"
mkdir -p "$LOCAL_DIR" "$LOCAL_OUT"
note() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOCAL_LOG.driver"; }

scrub_file() {
  local f="$1"
  [ -f "$f" ] || return 0
  if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] || [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    node -e '
      const fs = require("node:fs");
      const p = process.argv[1];
      let text = fs.readFileSync(p, "utf8");
      for (const k of ["CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"]) {
        const v = process.env[k];
        if (v && v.length >= 4 && text.includes(v)) text = text.split(v).join("[REDACTED]");
      }
      fs.writeFileSync(p, text, "utf8");
    ' "$f" 2>/dev/null || true
  fi
}

finish() {   # <PASS|FAIL> <mode> <run> <steps> <signatures>
  local line first
  scrub_file "$LOCAL_LOG"
  scrub_file "$LOCAL_LOG.driver"
  line="WEB-INT $1 mode=$2 run=$3 steps=$4 signatures=$5 log=$LOCAL_LOG"
  if [ "$1" = FAIL ] && [ -f "$LOCAL_LOG" ]; then
    first=$(grep -n -m1 -E '^STOP:|DEFECT |: FAIL |Error: |npm (ERR|error)' "$LOCAL_LOG" | cut -d: -f1)
    if [ -n "$first" ]; then
      sed -n "$(( first > 8 ? first - 8 : 1 )),$(( first + 40 ))p" "$LOCAL_LOG" >"$LOCAL_LOG.first-error"
      scrub_file "$LOCAL_LOG.first-error"
    fi
  fi
  echo "$line" >"$LOCAL_LOG.result"
  echo "$line"
  [ "$1" = PASS ]; exit $?
}
stop() { cp "$LOCAL_LOG.driver" "$LOCAL_LOG"; echo "STOP: $1" >>"$LOCAL_LOG"; finish FAIL "$REQ_MODE" 0 0/0 0; }

# Guard against passing secret values on the command line (argv leaks into ps).
if [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  for a in "$@"; do
    case "$a" in
      *"$CF_ACCESS_CLIENT_SECRET"*) stop "refusing secret value on command line" ;;
    esac
  done
fi

emit_forwarded_env() {
  local k
  for k in "${ALLOWLIST[@]}"; do
    if [ -n "${!k:-}" ]; then
      printf '%s\0%s\0' "$k" "${!k}"
    fi
  done
}

exec 8>"$LOCAL_DIR/web-int-$NAME.lock"
flock 8

note "worktree $WT ($(git -C "$WT" rev-parse --short HEAD 2>/dev/null) $(git -C "$WT" status --porcelain 2>/dev/null | wc -l) uncommitted) -> $HOST:$REMOTE_REL; mode=$REQ_MODE"
free_gib=$(ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p $REMOTE_REL/src $REMOTE_REL/journals opensquadron-ci/logs && df -P -BG opensquadron-ci | awk 'NR==2 {sub(\"G\",\"\",\$4); print \$4}'" 2>>"$LOCAL_LOG.driver") \
  || stop "ssh $HOST failed"
note "free disk on $HOST: ${free_gib} GiB (minimum $MIN_FREE_GIB)"
[ "${free_gib:-0}" -ge "$MIN_FREE_GIB" ] 2>/dev/null || stop "less than $MIN_FREE_GIB GiB free on $HOST (${free_gib:-?} GiB)"

# Sync sources into src/ only; journals/ and out-* live beside src/ so rsync --delete preserves them.
rsync -a --delete \
  --exclude='node_modules/' --exclude='/.git' --exclude='.web-gate/' --exclude='.cut1-out/' \
  --exclude='dist/' --exclude='build/' --exclude='.vite/' --exclude='coverage/' \
  --exclude='test-results/' --exclude='playwright-report/' --exclude='*.tsbuildinfo' \
  --exclude='/apps/android/' --exclude='/apps/ios/' \
  -e "ssh ${SSH_OPTS[*]}" "$WT/" "$HOST:$REMOTE_REL/src/" >>"$LOCAL_LOG.driver" 2>&1 \
  || stop "rsync to $HOST failed"
note "rsync done"

driver_args=""
for a in "$@"; do driver_args+=" $(printf '%q' "$a")"; done

# shellcheck disable=SC2029  # quoted remote path and driver args are intentionally expanded locally
out=$(emit_forwarded_env | ssh "${SSH_OPTS[@]}" "$HOST" \
  "bash $REMOTE_REL/src/apps/web/integration/cut1/remote.sh run $(printf '%q' "$NAME") \"\$HOME/$REMOTE_LOG_REL\" \"\$HOME/$REMOTE_OUT_REL\"$driver_args" \
  2>>"$LOCAL_LOG.driver")
rc=$?
note "box half exit $rc: $out"

scp -q "${SSH_OPTS[@]}" "$HOST:$REMOTE_LOG_REL" "$LOCAL_LOG" 2>>"$LOCAL_LOG.driver" \
  || echo "STOP: could not copy $REMOTE_LOG_REL back" >>"$LOCAL_LOG"
rsync -a -e "ssh ${SSH_OPTS[*]}" \
  --exclude='tmp/' --exclude='driver.stdout' \
  "$HOST:$REMOTE_OUT_REL/" "$LOCAL_OUT/" >>"$LOCAL_LOG.driver" 2>&1 || true

# Copy the remote journal back for inspection when --journal was passed.
if [ -n "$JOURNAL_ARG" ]; then
  case "$JOURNAL_ARG" in
    /*) remote_j="$JOURNAL_ARG" ;;
    *)  remote_j="$REMOTE_REL/journals/$JOURNAL_ARG" ;;
  esac
  scp -q "${SSH_OPTS[@]}" "$HOST:$remote_j" "$LOCAL_OUT/journal.json" 2>>"$LOCAL_LOG.driver" || true
fi

cat "$LOCAL_LOG.driver" >>"$LOCAL_LOG"

line=$(printf '%s\n' "$out" | grep -m1 '^RESULT ' || true)
[ -n "$line" ] || finish FAIL "$REQ_MODE" 0 0/0 0

st=$(printf '%s' "$line" | sed -n 's/.* status=\([^ ]*\).*/\1/p')
md=$(printf '%s' "$line" | sed -n 's/.* mode=\([^ ]*\).*/\1/p')
rn=$(printf '%s' "$line" | sed -n 's/.* run=\([^ ]*\).*/\1/p')
sp=$(printf '%s' "$line" | sed -n 's/.* steps=\([^ ]*\).*/\1/p')
sg=$(printf '%s' "$line" | sed -n 's/.* signatures=\([^ ]*\).*/\1/p')

if [ "$st" = PASS ]; then
  finish PASS "${md:-$REQ_MODE}" "${rn:-0}" "${sp:-0/0}" "${sg:-0}"
fi
finish FAIL "${md:-$REQ_MODE}" "${rn:-0}" "${sp:-0/0}" "${sg:-0}"
