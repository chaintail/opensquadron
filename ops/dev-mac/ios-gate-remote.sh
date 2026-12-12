#!/bin/bash
# Mac half of ops/dev-mac/ios-gate.sh. Runs on dev-mac from
# /Volumes/Work/opensquadron-ci/<name>/gate/, after the do-box half has copied the sources
# to /Volumes/Work/opensquadron-ci/<name>/src.
#
#   Usage: ios-gate-remote.sh <name>
#
# Checks free space on /Volumes/Work, takes the lock /Volumes/Work/opensquadron-ci/gate.lock
# (one of our gates at a time on this Mac), runs apps/ios/ci/test.sh (ChainCore `swift test`)
# and, when apps/ios/project.yml exists, xcodegen and an iOS Simulator build of the app.
# Everything it writes stays in the run folder. Prints one line on stdout:
#   RESULT chaincore=<passed>/<total> app=<OK|SKIP|FAIL> reason=<word>
# Env: OSQ_LOCK_WAIT (seconds, default 1800), OSQ_MIN_FREE_GIB (default 50),
#      OSQ_IOS_SCHEME (app scheme; default: the scheme named like the project, else the first).
set -uo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin

BASE=/Volumes/Work/opensquadron-ci
NAME=${1:-}
printf '%s' "$NAME" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9-]*$' || { echo "RESULT chaincore=0/0 app=SKIP reason=bad-name"; exit 2; }
RUN="$BASE/$NAME"
SRC="$RUN/src"
LOG="$RUN/gate.log"
FIRST="$RUN/gate.first-error"
MIN_FREE=${OSQ_MIN_FREE_GIB:-50}
WAIT=${OSQ_LOCK_WAIT:-1800}

app_default() { if [ -f "$SRC/apps/ios/project.yml" ]; then echo FAIL; else echo SKIP; fi; }
free_gib() { df -g /Volumes/Work | awk 'NR==2 {print $4}'; }
mounted() { [ "$(df -P /Volumes/Work 2>/dev/null | awk 'NR==2 {print $NF}')" = /Volumes/Work ]; }

if [ "${2:-}" != --locked ]; then
  { mounted && [ -d "$SRC/apps/ios" ]; } || { echo "RESULT chaincore=0/0 app=$(app_default) reason=no-run-folder"; exit 1; }
  : >"$LOG"
  : >"$FIRST"
  free=$(free_gib)
  if [ "${free:-0}" -lt "$MIN_FREE" ]; then
    echo "STOP: /Volumes/Work has ${free} GiB free, below ${MIN_FREE} GiB" >>"$LOG"
    echo "RESULT chaincore=0/0 app=$(app_default) reason=disk-${free}GiB"; exit 1
  fi
  echo "[$(date -u +%H:%M:%SZ)] waiting for $BASE/gate.lock (up to ${WAIT}s)" >>"$LOG"
  lockf -k -s -t "$WAIT" "$BASE/gate.lock" /bin/bash "$0" "$NAME" --locked
  rc=$?
  if [ "$rc" -eq 75 ]; then
    echo "STOP: lock $BASE/gate.lock held for more than ${WAIT}s" >>"$LOG"
    echo "RESULT chaincore=0/0 app=$(app_default) reason=lock-held"; exit 1
  fi
  exit "$rc"
fi

note() { echo "[$(date -u +%H:%M:%SZ)] $*" >>"$LOG"; }
note "lock taken; free $(free_gib) GiB; $(sw_vers -productVersion) $(swift --version 2>/dev/null | head -1)"
mkdir -p "$RUN/chaincore" "$RUN/tmp" "$RUN/swiftpm" "$RUN/derived"
export TMPDIR="$RUN/tmp/"

# ChainCore: the package's own runner, with its output and build folder in the run folder
# and SwiftPM's cache, configuration and security folders there too.
note "chaincore: apps/ios/ci/test.sh"
CHAINCORE_TEST_OUTPUT="$RUN/chaincore" /bin/bash "$SRC/apps/ios/ci/test.sh" \
  --cache-path "$RUN/swiftpm/cache" --config-path "$RUN/swiftpm/config" \
  --security-path "$RUN/swiftpm/security" >>"$LOG" 2>&1
cc_rc=$?
SWIFT_LOG="$RUN/chaincore/swift.log"
passed=0; failed=0; skipped=0
if [ -f "$SWIFT_LOG" ]; then
  note "chaincore: test.sh exit $cc_rc; swift log follows"
  cat "$SWIFT_LOG" >>"$LOG"
  # XCTest case lines, plus swift-testing test lines (not its run summary).
  passed=$(( $(grep -cE "^Test Case '.*' passed" "$SWIFT_LOG") + $(grep -E '^[^ ]+ Test .* passed after' "$SWIFT_LOG" | grep -vc 'Test run with') ))
  failed=$(( $(grep -cE "^Test Case '.*' failed" "$SWIFT_LOG") + $(grep -E '^[^ ]+ Test .* failed after' "$SWIFT_LOG" | grep -vc 'Test run with') ))
  skipped=$(grep -cE "^Test Case '.*' skipped" "$SWIFT_LOG")
else
  note "chaincore: test.sh exit $cc_rc and wrote no swift log"
fi
total=$(( passed + failed + skipped ))
cc_ok=0
[ "$cc_rc" -eq 0 ] && [ "$failed" -eq 0 ] && [ "$passed" -gt 0 ] && cc_ok=1

app=SKIP
extra=""
if [ -f "$SRC/apps/ios/project.yml" ]; then
  app=FAIL
  note "app: xcodegen $(xcodegen --version 2>/dev/null | awk '{print $2}')"
  if (cd "$SRC/apps/ios" && xcodegen generate --spec project.yml) >>"$LOG" 2>&1; then
    proj=$(find "$SRC/apps/ios" -maxdepth 1 -name '*.xcodeproj' | sort | head -1)
    scheme=${OSQ_IOS_SCHEME:-}
    if [ -z "$scheme" ] && [ -n "$proj" ]; then
      scheme=$(xcodebuild -list -json -project "$proj" 2>/dev/null | python3 -c '
import json, sys, os
p = json.load(sys.stdin)["project"]
s = p.get("schemes") or []
print(p["name"] if p["name"] in s else (s[0] if s else ""))')
    fi
    if [ -n "$proj" ] && [ -n "$scheme" ]; then
      note "app: xcodebuild $(basename "$proj") scheme $scheme for iOS Simulator"
      if [ "${OSQ_IOS_APP_TESTS:-0}" = 1 ]; then
        counts=$(/bin/bash "$(dirname "$0")/ios-app-tests.sh" "$RUN" "$proj" "$scheme" 2>>"$LOG")
        rc=$?
        if [[ "$counts" =~ ^[0-9]+/[0-9]+[[:space:]]failed=[0-9]+[[:space:]]skipped=[0-9]+$ ]]; then
          extra=" tests=$counts"
          if [ "$rc" -eq 0 ]; then app=OK; fi
        fi
        note "app tests exit=$rc$extra"
      elif xcodebuild -quiet -project "$proj" -scheme "$scheme" \
          -destination 'generic/platform=iOS Simulator' \
          -derivedDataPath "$RUN/derived" -clonedSourcePackagesDirPath "$RUN/derived/packages" \
          CODE_SIGNING_ALLOWED=NO build >>"$LOG" 2>&1; then
        app=OK
      else
        note "app: xcodebuild failed"
      fi
    else
      note "STOP: no project or scheme after xcodegen (project '$proj', scheme '$scheme')"
    fi
  else
    note "STOP: xcodegen generate failed"
  fi
fi

status=FAIL
[ "$cc_ok" -eq 1 ] && [ "$app" != FAIL ] && status=PASS
note "result $status chaincore=$passed/$total app=$app"
if [ "$status" = FAIL ]; then
  first=$(grep -n -m1 -E 'error:|error\(|Traceback| failed|FAILED|^STOP:' "$LOG" | cut -d: -f1)
  [ -n "$first" ] && sed -n "$(( first > 10 ? first - 10 : 1 )),$(( first + 30 ))p" "$LOG" >"$FIRST"
fi
echo "RESULT chaincore=$passed/$total app=$app$extra reason=$status"
[ "$status" = PASS ]
