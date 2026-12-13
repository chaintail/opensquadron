#!/usr/bin/env bash
# Android gate on run-box, from do-box, without GitHub.
#
#   Usage: ops/run-box/android-gate.sh <worktree> <name> [--unsigned-release]
#
# Copies what the Android Gradle builds read from <worktree> to
# run-box:~/opensquadron-ci/<name>/src with rsync, then on run-box runs the chaincore JVM
# tests (`check`), the app's `:app:assembleDebug` and `:app:testDebugUnitTest` under the box-wide
# gate lock (android-gate-remote.sh, the box half, is copied from this script's own folder, so any
# worktree can be gated, including branches that do not carry ops/run-box).
# Prints exactly one line:
#   ANDROID-GATE PASS|FAIL chaincore=<passed>/<total> app=<OK|FAIL> apptests=<passed>/<total> duration=<s> log=<path>
# The full log is copied back to <path>; <path>.first-error holds the lines around the
# first error when the gate fails. A full run with a cold Gradle cache takes many minutes:
# launch it detached and wait on the result file <path>.result.
# Env: OSQ_RUNBOX_HOST (default run-box), OSQ_GATE_LOG_DIR (default
# ~/claudes-world/tmp/opensquadron-ci); OSQ_LOCK_WAIT, OSQ_MIN_FREE_GIB, OSQ_BOX_TOOLS,
# OSQ_JAVA_HOME and OSQ_SDK_SOURCE pass through to the box half.
set -uo pipefail

mode=debug
if [ $# -eq 3 ] && [ "$3" = --unsigned-release ]; then
  mode=unsigned
elif [ $# -ne 2 ]; then
  sed -n '4,5p' "$0" >&2
  exit 2
fi
WT=$(cd "$1" 2>/dev/null && pwd) || { echo "no such worktree: $1" >&2; exit 2; }
NAME="$2"
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' || { echo "name must match [A-Za-z0-9][A-Za-z0-9._-]*" >&2; exit 2; }
[ -f "$WT/apps/android/settings.gradle.kts" ] || { echo "$WT has no apps/android/settings.gradle.kts" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
HOST=${OSQ_RUNBOX_HOST:-run-box}
SSH_OPTS=(-o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=10)
LOCAL_DIR=${OSQ_GATE_LOG_DIR:-$HOME/claudes-world/tmp/opensquadron-ci}
TS=$(date +%Y%m%d-%H%M%S)
BASE="android-gate-$NAME-$TS"
LOCAL_LOG="$LOCAL_DIR/$BASE.log"
REMOTE_REL="opensquadron-ci/$NAME"
REMOTE_LOG_REL="opensquadron-ci/logs/$BASE.log"
mkdir -p "$LOCAL_DIR"
START=$(date +%s)
note() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOCAL_LOG.driver"; }

finish() {   # <PASS|FAIL> <chaincore> <app> <apptests>
  local line
  line="ANDROID-GATE $1 chaincore=$2 app=$3 apptests=$4 duration=$(( $(date +%s) - START )) log=$LOCAL_LOG"
  if [ "$1" = FAIL ] && [ -f "$LOCAL_LOG" ]; then
    first=$(grep -n -m1 -E '^e: |error:|FAILED|What went wrong|STOP:|Could not resolve|Exception' "$LOCAL_LOG" | cut -d: -f1)
    if [ -n "$first" ]; then
      sed -n "$(( first > 8 ? first - 8 : 1 )),$(( first + 30 ))p" "$LOCAL_LOG" >"$LOCAL_LOG.first-error"
    fi
  fi
  echo "$line" >"$LOCAL_LOG.result"
  echo "$line"
  [ "$1" = PASS ]; exit $?
}

# One gate per name at a time on this side (the source folder on run-box is per name).
exec 8>"$LOCAL_DIR/android-gate-$NAME.lock"
flock 8

note "worktree $WT ($(git -C "$WT" rev-parse --short HEAD 2>/dev/null) $(git -C "$WT" status --porcelain 2>/dev/null | wc -l) uncommitted) -> $HOST:$REMOTE_REL"
ssh "${SSH_OPTS[@]}" "$HOST" "mkdir -p $REMOTE_REL/src $REMOTE_REL/gate opensquadron-ci/logs" >>"$LOCAL_LOG.driver" 2>&1 \
  || { cp "$LOCAL_LOG.driver" "$LOCAL_LOG"; echo "STOP: ssh $HOST failed" >>"$LOCAL_LOG"; finish FAIL not-run:ssh not-run:ssh not-run:ssh; }

# What the Gradle builds read (apps/android/README.md, "What the build reads"): the Android
# sources, the token outputs, fonts and launcher icon, vectors, V2 swap fixtures, the contract schema and
# fixtures, owner.json, the decode wording table that chaincore decoders render from, and the
# QA-02 differential suite with its corpus (tools/proof/diff), which chaincore's tests include.
# Build outputs and local Gradle state are never sent; --delete keeps the copy exact.
rsync -a --delete --prune-empty-dirs \
  --exclude='/apps/android/build/' --exclude='/apps/android/.gradle/' --exclude='/apps/android/.kotlin/' \
  --exclude='/apps/android/**/build/' --exclude='/apps/android/**/.gradle/' \
  --exclude='/apps/android/**/.kotlin/' --exclude='/apps/android/local.properties' \
  --exclude='google-services.json' --exclude='*.jks' --exclude='*.keystore' --exclude='key.properties' \
  --include='/apps/' --include='/apps/android/***' \
  --include='/packages/' \
  --include='/packages/ui-tokens/' --include='/packages/ui-tokens/out/***' \
  --include='/packages/ui-tokens/fonts/***' --include='/packages/ui-tokens/brand/***' \
  --include='/packages/vectors/' --include='/packages/vectors/out/***' \
  --include='/packages/swap/' --include='/packages/swap/test/' --include='/packages/swap/test/v2/' \
  --include='/packages/swap/test/v2/*.json' \
  --include='/packages/contracts/' --include='/packages/contracts/schema/***' \
  --include='/packages/contracts/fixtures/***' \
  --include='/packages/decode/' --include='/packages/decode/src/' \
  --include='/packages/decode/src/words/***' \
  --include='/docs/' --include='/docs/decisions/' --include='/docs/decisions/owner.json' \
  --include='/tools/' --include='/tools/proof/' --include='/tools/proof/diff/***' \
  --include='/tools/gates/' --include='/tools/gates/a1/' --include='/tools/gates/a1/debug/***' \
  --exclude='*' \
  -e "ssh ${SSH_OPTS[*]}" "$WT/" "$HOST:$REMOTE_REL/src/" >>"$LOCAL_LOG.driver" 2>&1 \
  && rsync -a -e "ssh ${SSH_OPTS[*]}" "$HERE/android-gate-remote.sh" "$HOST:$REMOTE_REL/gate/" >>"$LOCAL_LOG.driver" 2>&1 \
  || { cp "$LOCAL_LOG.driver" "$LOCAL_LOG"; echo "STOP: rsync to $HOST failed" >>"$LOCAL_LOG"; finish FAIL not-run:rsync not-run:rsync not-run:rsync; }
note "rsync done"

env_args=""
for v in OSQ_LOCK_WAIT OSQ_MIN_FREE_GIB OSQ_BOX_TOOLS OSQ_JAVA_HOME OSQ_SDK_SOURCE; do
  [ -n "${!v:-}" ] && env_args+="$v=$(printf '%q' "${!v}") "
done
# shellcheck disable=SC2029  # expansion on this side is intended
out=$(ssh "${SSH_OPTS[@]}" "$HOST" "${env_args}bash $REMOTE_REL/gate/android-gate-remote.sh $(printf '%q' "$NAME") \"\$HOME/$REMOTE_LOG_REL\" $mode" 2>>"$LOCAL_LOG.driver")
rc=$?
note "box half exit $rc: $out"

scp -q "${SSH_OPTS[@]}" "$HOST:$REMOTE_LOG_REL" "$LOCAL_LOG" 2>>"$LOCAL_LOG.driver" || echo "STOP: could not copy $REMOTE_LOG_REL back" >>"$LOCAL_LOG"
cat "$LOCAL_LOG.driver" >>"$LOCAL_LOG"

line=$(printf '%s\n' "$out" | grep -m1 '^RESULT ')
[ -n "$line" ] || finish FAIL "not-run:box-exit-$rc" "not-run:box-exit-$rc" "not-run:box-exit-$rc"
cc=$(printf '%s' "$line" | sed -n 's/.* chaincore=\([^ ]*\).*/\1/p')
app=$(printf '%s' "$line" | sed -n 's/.* app=\([^ ]*\).*/\1/p')
at=$(printf '%s' "$line" | sed -n 's/.* apptests=\([^ ]*\).*/\1/p')
if [ "$mode" = unsigned ]; then
  if [[ "$line" =~ debug=([a-f0-9]{64})\ unsigned=([a-f0-9]{64})$ ]]; then
    printf '%s  app-debug.apk\n%s  app-release-unsigned.apk\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" >"$LOCAL_LOG.apks" ||
      finish FAIL "$cc" FAIL "$at"
  else
    finish FAIL "$cc" FAIL "$at"
  fi
fi
if [ "$app" = OK ] && printf '%s' "$cc" | grep -Eq '^[0-9]+/[0-9]+$' && printf '%s' "$at" | grep -Eq '^[0-9]+/[0-9]+$'; then
  finish PASS "$cc" "$app" "$at"
fi
finish FAIL "$cc" "$app" "$at"
