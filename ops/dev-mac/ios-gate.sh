#!/usr/bin/env bash
# iOS gate on dev-mac, from do-box.
#
#   Usage: ops/dev-mac/ios-gate.sh <worktree> <name>      (name: letters, digits, hyphens)
#
# Copies apps/ios and what its tests and the app build read from <worktree> to
# dev-mac:/Volumes/Work/opensquadron-ci/<name>/src with rsync --delete, then on the Mac runs
# the ChainCore package tests (apps/ios/ci/test.sh) and, only when apps/ios/project.yml
# exists, xcodegen and an iOS Simulator build of the app, under the lock
# /Volumes/Work/opensquadron-ci/gate.lock (ios-gate-remote.sh, the Mac half, is copied from
# this script's own folder, so any worktree can be gated). Prints exactly one line:
#   IOS-GATE PASS|FAIL chaincore=<passed>/<total> app=<OK|SKIP|FAIL> duration=<s> log=<path on the Mac>
# The log and, on FAIL, gate.first-error (the lines around the first error) stay
# in the run folder on the Mac. When the Mac cannot be reached or the copy fails, the reason is
# in ~/claudes-world/tmp/opensquadron-ci/ios-gate-<name>.driver.log on do-box.
# Env: OSQ_DEVMAC_HOST (default dev-mac), OSQ_GATE_LOG_DIR; OSQ_LOCK_WAIT, OSQ_MIN_FREE_GIB
# OSQ_IOS_APP_TESTS (1 to run isolated app XCTest) and OSQ_IOS_SCHEME pass through to the Mac half.
set -uo pipefail

[ $# -eq 2 ] || { sed -n '4,4p' "$0" >&2; exit 2; }
WT=$(cd "$1" 2>/dev/null && pwd) || { echo "no such worktree: $1" >&2; exit 2; }
NAME="$2"
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]*$' || { echo "name must be letters, digits and hyphens" >&2; exit 2; }
[ -f "$WT/apps/ios/ChainCore/Package.swift" ] || { echo "$WT has no apps/ios/ChainCore/Package.swift" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd)
HOST=${OSQ_DEVMAC_HOST:-dev-mac}
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=10)
RUN="/Volumes/Work/opensquadron-ci/$NAME"
MAC_LOG="$RUN/gate.log"
MIN_FREE=${OSQ_MIN_FREE_GIB:-50}
LOCAL_DIR=${OSQ_GATE_LOG_DIR:-$HOME/claudes-world/tmp/opensquadron-ci}
mkdir -p "$LOCAL_DIR"
DRIVER_LOG="$LOCAL_DIR/ios-gate-$NAME.driver.log"
START=$(date +%s)
APP_IF_NOT_RUN=SKIP; [ -f "$WT/apps/ios/project.yml" ] && APP_IF_NOT_RUN=FAIL
note() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$DRIVER_LOG"; }

finish() {   # <PASS|FAIL> <passed/total> <app>
  local extra=""
  if [ "${OSQ_IOS_APP_TESTS:-0}" = 1 ]; then
    extra=" tests=${tests:-0/0} failed=${failed:-0} skipped=${skipped:-0}"
  fi
  echo "IOS-GATE $1 chaincore=$2 app=$3$extra duration=$(( $(date +%s) - START )) log=$MAC_LOG"
  [ "$1" = PASS ]; exit $?
}

# One gate per name at a time from this box (the run folder on the Mac is per name).
exec 8>"$LOCAL_DIR/ios-gate-$NAME.lock"
flock 8
: >"$DRIVER_LOG"
note "worktree $WT ($(git -C "$WT" rev-parse --short HEAD 2>/dev/null) $(git -C "$WT" status --porcelain 2>/dev/null | wc -l) uncommitted) -> $HOST:$RUN"

# The volume must be mounted (never write to the system volume) and have room.
# shellcheck disable=SC2029  # $RUN and $MIN_FREE expand on this side on purpose
pre=$(ssh "${SSH_OPTS[@]}" "$HOST" "
  [ \"\$(df -P /Volumes/Work 2>/dev/null | awk 'NR==2 {print \$NF}')\" = /Volumes/Work ] || { echo STOP not-mounted; exit 0; }
  free=\$(df -g /Volumes/Work | awk 'NR==2 {print \$4}')
  [ \"\$free\" -ge $MIN_FREE ] || { echo STOP disk-\${free}GiB; exit 0; }
  mkdir -p '$RUN/src' '$RUN/gate' && echo OK \$free" 2>>"$DRIVER_LOG")
note "precheck: ${pre:-ssh failed}"
case "$pre" in
  OK*) ;;
  *) finish FAIL 0/0 "$APP_IF_NOT_RUN" ;;
esac

# What the tests and the app build read: apps/ios, the vectors, the contract schema and
# fixtures (generated fixtures included), the design token outputs, fonts and brand assets,
# the decode wording table, owner.json and the G-JS0 gate file. Build products and generated projects are never
# sent; --delete keeps the copy exact, inside the fixed folder <name>/src only.
rsync -a --delete --prune-empty-dirs \
  --exclude='.build/' --exclude='.swiftpm/' --exclude='DerivedData/' --exclude='xcuserdata/' \
  --exclude='*.xcodeproj/' --exclude='*.xcworkspace/' --exclude='.DS_Store' \
  --include='/apps/' --include='/apps/ios/***' \
  --include='/packages/' \
  --include='/packages/vectors/' --include='/packages/vectors/out/***' \
  --include='/packages/contracts/' --include='/packages/contracts/schema/***' \
  --include='/packages/contracts/fixtures/***' \
  --include='/packages/ui-tokens/' --include='/packages/ui-tokens/out/***' \
  --include='/packages/ui-tokens/fonts/***' --include='/packages/ui-tokens/brand/***' \
  --include='/packages/decode/' --include='/packages/decode/src/' \
  --include='/packages/decode/src/words/***' \
  --include='/docs/' --include='/docs/decisions/' --include='/docs/decisions/owner.json' \
  --include='/proof/' --include='/proof/gates/' --include='/proof/gates/js0.json' \
  --include='/tools/' --include='/tools/proof/' \
  --include='/tools/proof/diff/***' --include='/tools/proof/diff-swift/***' \
  --exclude='*' \
  -e "ssh ${SSH_OPTS[*]}" "$WT/" "$HOST:$RUN/src/" >>"$DRIVER_LOG" 2>&1 \
  || { note "STOP: rsync of the sources to $HOST failed"; finish FAIL 0/0 "$APP_IF_NOT_RUN"; }
rsync -a -e "ssh ${SSH_OPTS[*]}" "$HERE/ios-gate-remote.sh" "$HERE/ios-app-tests.sh" "$HOST:$RUN/gate/" >>"$DRIVER_LOG" 2>&1 \
  || { note "STOP: rsync of the Mac half to $HOST failed"; finish FAIL 0/0 "$APP_IF_NOT_RUN"; }
note "rsync done"

env_args=""
for v in OSQ_LOCK_WAIT OSQ_MIN_FREE_GIB OSQ_IOS_APP_TESTS OSQ_IOS_SCHEME; do
  [ -n "${!v:-}" ] && env_args+="$v=$(printf '%q' "${!v}") "
done
# shellcheck disable=SC2029  # expansion on this side is intended
out=$(ssh "${SSH_OPTS[@]}" "$HOST" "${env_args}/bin/bash '$RUN/gate/ios-gate-remote.sh' '$NAME'" 2>>"$DRIVER_LOG")
rc=$?
note "Mac half exit $rc: $out"

line=$(printf '%s\n' "$out" | grep -m1 '^RESULT ')
[ -n "$line" ] || finish FAIL 0/0 "$APP_IF_NOT_RUN"
cc=$(printf '%s' "$line" | sed -n 's/.* chaincore=\([0-9]*\/[0-9]*\).*/\1/p')
app=$(printf '%s' "$line" | sed -n 's/.* app=\([A-Z]*\).*/\1/p')
[ -n "$cc" ] || cc=0/0
[ -n "$app" ] || app=$APP_IF_NOT_RUN
if [ "${OSQ_IOS_APP_TESTS:-0}" = 1 ]; then
  tests=$(printf '%s' "$line" | sed -n 's|.* tests=\([0-9]*/[0-9]*\).*|\1|p')
  failed=$(printf '%s' "$line" | sed -n 's|.* failed=\([0-9]*\).*|\1|p')
  skipped=$(printf '%s' "$line" | sed -n 's|.* skipped=\([0-9]*\).*|\1|p')
  [[ "$tests" =~ ^[1-9][0-9]*/[1-9][0-9]*$ && "$failed" = 0 && "$skipped" =~ ^[0-9]+$ ]] || finish FAIL "$cc" "$app"
fi
if [ "$rc" -eq 0 ] && printf '%s' "$line" | grep -q ' reason=PASS$'; then finish PASS "$cc" "$app"; fi
finish FAIL "$cc" "$app"
