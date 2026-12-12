#!/bin/bash
# Run only from the remote gate, under its existing lock. No signing or existing device is used.
set -eu -o pipefail
run=${1:?run directory}
project=${2:?xcode project}
scheme=${3:?scheme}
case "$run" in /Volumes/Work/opensquadron-ci/*) ;; *) exit 2;; esac
folder=$(mktemp -d "$run/app-tests.XXXXXXXX")
device_type=com.apple.CoreSimulator.SimDeviceType.iPhone-17
runtime=$(xcrun simctl list runtimes -j | python3 -c '
import json, sys
choices = [r for r in json.load(sys.stdin)["runtimes"]
           if r.get("isAvailable") and ".iOS-" in r["identifier"] and int(r["version"].split(".")[0]) >= 26]
if not choices: sys.exit("STOP: no installed iOS runtime for iPhone 17")
print(max(choices, key=lambda r: tuple(map(int,r["version"].split("."))))["identifier"])')
device=$(xcrun simctl create "OpenSquadron-$(basename "$folder")" "$device_type" "$runtime")
# Limit cleanup to the new device identifier returned by this specific create call.
printf '%s\n' "$device" | grep -Eq '^[A-Fa-f0-9]{8}(-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$' || exit 1
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  xcrun simctl shutdown "$device" >/dev/null 2>&1 || true
  if ! xcrun simctl delete "$device"; then
    echo "STOP: disposable simulator could not be removed: $device" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
result="$folder/App.xcresult"
build_rc=0
xcodebuild -project "$project" -scheme "$scheme" -configuration Debug \
  -destination "platform=iOS Simulator,id=$device" -destination-timeout 120 \
  -derivedDataPath "$run/derived" -clonedSourcePackagesDirPath "$run/derived/packages" \
  -parallel-testing-enabled NO -test-timeouts-enabled YES -maximum-test-execution-time-allowance 180 \
  -resultBundlePath "$result" CODE_SIGNING_ALLOWED=NO test >&2 || build_rc=$?
[ -d "$result" ] || { echo 'STOP: no XCTest result bundle' >&2; exit 1; }
xcrun xcresulttool get test-results summary --path "$result" > "$folder/summary.json"
python3 - "$folder/summary.json" "$build_rc" <<'PY'
import json,sys
with open(sys.argv[1]) as file:
    data=json.load(file)
passed,failed,skipped,total=[int(data[k]) for k in ("passedTests","failedTests","skippedTests","totalTestCount")]
print(f"{passed}/{total} failed={failed} skipped={skipped}")
if sys.argv[2] != "0" or data.get("result") != "Passed" or failed or passed < 1 or passed + skipped != total:
    sys.exit(1)
PY
