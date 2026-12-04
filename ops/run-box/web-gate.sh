#!/usr/bin/env bash
# Web gate on run-box, from do-box: the web app's browser suites run on the CI box, not here.
#
#   Usage: ops/run-box/web-gate.sh <worktree> <name> [suite ...]
#
# <name>: letters, digits and hyphens. <suite>: a feature or panel folder name under
# apps/web/src/{features,panels} (or "typecheck"); with none, typecheck plus every suite found.
# Copies <worktree> without node_modules, .git, build output and apps/android, apps/ios to
# run-box:~/opensquadron-ci/web-<name>/src with rsync --delete (the same folder is replaced for
# the same name; nothing is deleted by a computed path), then on run-box (web-gate-remote.sh,
# copied from this script's own folder) runs npm ci and the suites: two web gates at most at once,
# three suites at most at once, at most six CPUs. The Android gate's lock is not taken.
# Prints exactly one line:
#   WEB-GATE PASS|FAIL suites=<passed>/<total> tests=<passed>/<total> failed=<names>|- duration=<s> log=<path>
# The full log is copied back to <path> and never printed; <path>.first-error holds the lines
# around the first error when the gate fails, <path>.result the result line. A full run takes
# minutes: launch it detached and wait on the result file.
# Env: OSQ_RUNBOX_HOST (default run-box), OSQ_GATE_LOG_DIR (default
# ~/claudes-world/tmp/opensquadron-ci), OSQ_MIN_FREE_GIB (default 20); OSQ_LOCK_WAIT,
# OSQ_WEB_CPUS, OSQ_WEB_PARALLEL and OSQ_WEB_SUITE_TIMEOUT pass through to the box half.
set -uo pipefail

[ $# -ge 2 ] || { sed -n '4,4p' "$0" >&2; exit 2; }
WT=$(cd "$1" 2>/dev/null && pwd) || { echo "no such worktree: $1" >&2; exit 2; }
NAME="$2"; shift 2
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9-]+$' || { echo "name must be letters, digits and hyphens" >&2; exit 2; }
for s in "$@"; do
  printf '%s' "$s" | grep -Eq '^[a-z0-9-]+$' || { echo "suite names are folder names (a-z, 0-9, -): $s" >&2; exit 2; }
done
[ -f "$WT/apps/web/package.json" ] && [ -f "$WT/package-lock.json" ] || { echo "$WT has no apps/web/package.json or package-lock.json" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
HOST=${OSQ_RUNBOX_HOST:-run-box}
SSH_OPTS=(-o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=10)
LOCAL_DIR=${OSQ_GATE_LOG_DIR:-$HOME/claudes-world/tmp/opensquadron-ci}
MIN_FREE_GIB=${OSQ_MIN_FREE_GIB:-20}
TS=$(date +%Y%m%d-%H%M%S)
BASE="web-gate-$NAME-$TS"
LOCAL_LOG="$LOCAL_DIR/$BASE.log"
REMOTE_REL="opensquadron-ci/web-$NAME"
REMOTE_LOG_REL="opensquadron-ci/logs/$BASE.log"
mkdir -p "$LOCAL_DIR"
START=$(date +%s)
note() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOCAL_LOG.driver"; }

finish() {   # <PASS|FAIL> <suites> <tests> <failed>
  local line first
  line="WEB-GATE $1 suites=$2 tests=$3 failed=$4 duration=$(( $(date +%s) - START )) log=$LOCAL_LOG"
  if [ "$1" = FAIL ] && [ -f "$LOCAL_LOG" ]; then
    first=$(grep -n -m1 -E '^STOP:|STOP: |✘|^\s+[0-9]+\) |^FAIL |error TS[0-9]+|npm (ERR|error)|Error: ' "$LOCAL_LOG" | cut -d: -f1)
    [ -n "$first" ] || first=$(grep -n -m1 -E '^== step [0-9]+ exit [1-9]|suite [^ ]+: fail' "$LOCAL_LOG" | cut -d: -f1)
    if [ -n "$first" ]; then
      sed -n "$(( first > 8 ? first - 8 : 1 )),$(( first + 40 ))p" "$LOCAL_LOG" >"$LOCAL_LOG.first-error"
    fi
  fi
  echo "$line" >"$LOCAL_LOG.result"
  echo "$line"
  [ "$1" = PASS ]; exit $?
}
stop() { cp "$LOCAL_LOG.driver" "$LOCAL_LOG"; echo "STOP: $1" >>"$LOCAL_LOG"; finish FAIL 0/0 0/0 "not-run:$2"; }

# One gate per name at a time on this side (the folder on run-box is per name).
exec 8>"$LOCAL_DIR/web-gate-$NAME.lock"
flock 8

note "worktree $WT ($(git -C "$WT" rev-parse --short HEAD 2>/dev/null) $(git -C "$WT" status --porcelain 2>/dev/null | wc -l) uncommitted) -> $HOST:$REMOTE_REL; suites: ${*:-all}"
free_gib=$(ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p $REMOTE_REL/src $REMOTE_REL/gate opensquadron-ci/logs && df -P -BG opensquadron-ci | awk 'NR==2 {sub(\"G\",\"\",\$4); print \$4}'" 2>>"$LOCAL_LOG.driver") \
  || stop "ssh $HOST failed" ssh
note "free disk on $HOST: ${free_gib} GiB (minimum $MIN_FREE_GIB)"
[ "${free_gib:-0}" -ge "$MIN_FREE_GIB" ] 2>/dev/null || stop "less than $MIN_FREE_GIB GiB free on $HOST (${free_gib:-?} GiB)" "disk-${free_gib:-unknown}GiB"

# The whole worktree except dependencies, git data, build and test output and the native apps.
# --delete keeps the copy exact (it also clears the previous run's .web-gate outputs); excluded
# paths on the box (node_modules) are left for npm ci.
rsync -a --delete \
  --exclude='node_modules/' --exclude='/.git' --exclude='.web-gate/' \
  --exclude='dist/' --exclude='build/' --exclude='.vite/' --exclude='coverage/' \
  --exclude='test-results/' --exclude='playwright-report/' --exclude='*.tsbuildinfo' \
  --exclude='/apps/android/' --exclude='/apps/ios/' \
  -e "ssh ${SSH_OPTS[*]}" "$WT/" "$HOST:$REMOTE_REL/src/" >>"$LOCAL_LOG.driver" 2>&1 \
  && rsync -a -e "ssh ${SSH_OPTS[*]}" "$HERE/web-gate-remote.sh" "$HOST:$REMOTE_REL/gate/" >>"$LOCAL_LOG.driver" 2>&1 \
  || stop "rsync to $HOST failed" rsync
note "rsync done"

env_args="OSQ_MIN_FREE_GIB=$(printf '%q' "$MIN_FREE_GIB") "
for v in OSQ_LOCK_WAIT OSQ_WEB_CPUS OSQ_WEB_PARALLEL OSQ_WEB_SUITE_TIMEOUT; do
  [ -n "${!v:-}" ] && env_args+="$v=$(printf '%q' "${!v}") "
done
suite_args=""
for s in "$@"; do suite_args+=" $(printf '%q' "$s")"; done
# shellcheck disable=SC2029  # expansion on this side is intended
out=$(ssh "${SSH_OPTS[@]}" "$HOST" "${env_args}bash $REMOTE_REL/gate/web-gate-remote.sh run $(printf '%q' "$NAME") \"\$HOME/$REMOTE_LOG_REL\"$suite_args" 2>>"$LOCAL_LOG.driver")
rc=$?
note "box half exit $rc: $out"

scp -q "${SSH_OPTS[@]}" "$HOST:$REMOTE_LOG_REL" "$LOCAL_LOG" 2>>"$LOCAL_LOG.driver" || echo "STOP: could not copy $REMOTE_LOG_REL back" >>"$LOCAL_LOG"
cat "$LOCAL_LOG.driver" >>"$LOCAL_LOG"

line=$(printf '%s\n' "$out" | grep -m1 '^RESULT ')
[ -n "$line" ] || finish FAIL 0/0 0/0 "not-run:box-exit-$rc"
suites=$(printf '%s' "$line" | sed -n 's/.* suites=\([^ ]*\).*/\1/p')
tests=$(printf '%s' "$line" | sed -n 's/.* tests=\([^ ]*\).*/\1/p')
failed=$(printf '%s' "$line" | sed -n 's/.* failed=\([^ ]*\).*/\1/p')
if [ "$failed" = - ] && [ "${suites%%/*}" = "${suites##*/}" ] && [ "${suites##*/}" -gt 0 ] 2>/dev/null; then
  finish PASS "$suites" "$tests" -
fi
finish FAIL "$suites" "$tests" "$failed"
