#!/usr/bin/env bash
# Box half of the Android gate. android-gate.sh copies this file to
# ~/opensquadron-ci/<name>/gate/ on run-box and runs it there over ssh:
#
#   bash ~/opensquadron-ci/<name>/gate/android-gate-remote.sh <name> <log>
#
# Expects the sources under ~/opensquadron-ci/<name>/src (same layout as the repository).
# Everything goes to <log>; stdout carries exactly one line:
#   RESULT chaincore=<passed>/<total>|FAIL:<passed>/<total>|not-run:<why> app=OK|FAIL|not-run:<why> apptests=<passed>/<total>|FAIL:<passed>/<total>|not-run:<why>
#
# Toolchain: the JDK 21 and Android SDK already on the box (read-only; see TOOLS below),
# a Gradle distribution downloaded once into ~/opensquadron-ci/toolchain at the version and
# sha256 of apps/android/gradle/wrapper/gradle-wrapper.properties, and a Gradle user home of
# our own. The SDK is a folder of our own whose packages link to the box's SDK, so nothing
# Gradle or AGP writes lands outside ~/opensquadron-ci.
# Lock: the box-wide heavy-job lock (LOCK below), the one the owner's other gate chain
# takes, held for all Gradle steps. It is opened read-only (flock does
# not need write access), so no group change is needed.
set -uo pipefail

NAME="$1"; LOG="$2"
MODE=${3:-debug}
CI="$HOME/opensquadron-ci"
ROOT="$CI/$NAME"
SRC="$ROOT/src"
TC="$CI/toolchain"
TOOLS=${OSQ_BOX_TOOLS:-/home/ops/clanworld-ci/tools}
JDK=${OSQ_JAVA_HOME:-$TOOLS/jdk21}
SDK_SOURCE=${OSQ_SDK_SOURCE:-$TOOLS/android-sdk}
SDK="$CI/android-sdk"
LOCK=${OSQ_GATE_LOCK:-/var/lib/folio-gate/gate-chain.lock}
LOCK_WAIT=${OSQ_LOCK_WAIT:-1800}
MIN_FREE_GIB=${OSQ_MIN_FREE_GIB:-20}

mkdir -p "$(dirname "$LOG")"
: >"$LOG"
say() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOG"; }
result() { say "result chaincore=$1 app=$2 apptests=$3${4:-}"; echo "RESULT chaincore=$1 app=$2 apptests=$3${4:-}"; exit 0; }

count_junit() {
  python3 -I - "$1" <<'PY'
import sys, glob, xml.etree.ElementTree as ET
t = f = s = 0
for p in glob.glob(sys.argv[1] + "/TEST-*.xml"):
    r = ET.parse(p).getroot()
    t += int(r.get("tests", 0)); s += int(r.get("skipped", 0))
    f += int(r.get("failures", 0)) + int(r.get("errors", 0))
print(t, f, s)
PY
}

say "gate $NAME on $(hostname) as $(id -un)"

# 1. Disk.
free_gib=$(df -P -BG "$CI" | awk 'NR==2 {sub("G","",$4); print $4}')
say "free disk under $CI: ${free_gib} GiB (minimum ${MIN_FREE_GIB})"
if [ "${free_gib:-0}" -lt "$MIN_FREE_GIB" ]; then
  say "STOP: less than ${MIN_FREE_GIB} GiB free"
  result "not-run:disk-${free_gib}GiB" "not-run:disk-${free_gib}GiB" "not-run:disk-${free_gib}GiB"
fi

# 2. Toolchain.
if [ ! -x "$JDK/bin/java" ]; then say "STOP: no JDK at $JDK"; result not-run:no-jdk not-run:no-jdk not-run:no-jdk; fi
for p in platforms/android-35 build-tools/35.0.0 platform-tools licenses; do
  [ -e "$SDK_SOURCE/$p" ] || { say "STOP: $SDK_SOURCE/$p missing"; result not-run:no-sdk not-run:no-sdk not-run:no-sdk; }
done
mkdir -p "$SDK/platforms" "$SDK/build-tools" "$SDK/licenses"
for p in "$SDK_SOURCE"/platforms/* "$SDK_SOURCE"/build-tools/*; do
  [ -d "$p" ] || continue
  rel=${p#"$SDK_SOURCE"/}
  [ -e "$SDK/$rel" ] || ln -s "$p" "$SDK/$rel"
done
[ -e "$SDK/platform-tools" ] || ln -s "$SDK_SOURCE/platform-tools" "$SDK/platform-tools"
cp -f "$SDK_SOURCE"/licenses/* "$SDK/licenses/"

props="$SRC/apps/android/gradle/wrapper/gradle-wrapper.properties"
dist_url=$(sed -n 's#^distributionUrl=##p' "$props" | sed 's#\\:#:#g')
dist_sha=$(sed -n 's#^distributionSha256Sum=##p' "$props")
gradle_version=$(printf '%s' "$dist_url" | sed -n 's#.*/gradle-\(.*\)-bin\.zip$#\1#p')
[ -n "$gradle_version" ] && [ -n "$dist_sha" ] || { say "STOP: cannot read the Gradle version from $props"; result not-run:gradle-props not-run:gradle-props not-run:gradle-props; }
GRADLE_DIR="$TC/gradle-$gradle_version"
if [ ! -x "$GRADLE_DIR/bin/gradle" ]; then
  mkdir -p "$TC"
  zip="$TC/gradle-$gradle_version-bin.zip"
  say "download $dist_url"
  curl -fsSL --retry 3 -o "$zip.part" "$dist_url" >>"$LOG" 2>&1 || { say "STOP: Gradle download failed"; result not-run:gradle-download not-run:gradle-download not-run:gradle-download; }
  echo "$dist_sha  $zip.part" | sha256sum -c - >>"$LOG" 2>&1 || { say "STOP: Gradle sha256 mismatch"; result not-run:gradle-sha256 not-run:gradle-sha256 not-run:gradle-sha256; }
  mv "$zip.part" "$zip"
  unzip -q -o "$zip" -d "$TC" >>"$LOG" 2>&1 || { say "STOP: unzip failed"; result not-run:gradle-unzip not-run:gradle-unzip not-run:gradle-unzip; }
fi

export JAVA_HOME="$JDK" ANDROID_HOME="$SDK" ANDROID_SDK_ROOT="$SDK"
export GRADLE_USER_HOME="$CI/gradle-home"
export PATH="$JDK/bin:$GRADLE_DIR/bin:$PATH"
printf 'sdk.dir=%s\n' "$SDK" >"$SRC/apps/android/local.properties"
GRADLE_ARGS=(--no-daemon --console=plain --max-workers=2
  -Dorg.gradle.jvmargs=-Xmx3g -Dkotlin.daemon.jvmargs=-Xmx1g
  -Pkotlin.compiler.execution.strategy=in-process -Pandroid.useAndroidX=true)
say "java: $("$JDK/bin/java" -version 2>&1 | head -1)"
say "gradle: $gradle_version at $GRADLE_DIR; sdk: $SDK -> $SDK_SOURCE"

# 3. Lock.
[ -r "$LOCK" ] || { say "STOP: cannot read $LOCK"; result not-run:lock-open not-run:lock-open not-run:lock-open; }
exec 9<"$LOCK"
say "waiting for $LOCK (up to ${LOCK_WAIT}s)"
t0=$(date +%s)
if ! flock -w "$LOCK_WAIT" 9; then
  say "STOP: $LOCK still held after ${LOCK_WAIT}s"
  result not-run:lock-held not-run:lock-held not-run:lock-held
fi
say "lock acquired after $(( $(date +%s) - t0 ))s"
if [ "$MODE" = unsigned ] && [ -f "$SRC/apps/android/app/google-services.json" ]; then
  say "STOP: package verification requires an unprovisioned build"
  result not-run:configuration not-run:configuration not-run:configuration
fi

# 4. chaincore JVM tests (the same task as .github/workflows/chaincore.yml).
say "step chaincore: gradle -p apps/android/chaincore check"
results="$SRC/apps/android/chaincore/build/test-results/test"
( cd "$SRC" && gradle "${GRADLE_ARGS[@]}" -p apps/android/chaincore check ) >>"$LOG" 2>&1
cc_rc=$?
counts=$(count_junit "$results")
read -r cc_total cc_failed cc_skipped <<<"${counts:-0 0 0}"
cc_passed=$(( cc_total - cc_failed - cc_skipped ))
say "step chaincore exit $cc_rc: tests=$cc_total failed=$cc_failed skipped=$cc_skipped"
if [ "$cc_rc" -eq 0 ] && [ "$cc_total" -gt 0 ]; then cc="$cc_passed/$cc_total"; else cc="FAIL:$cc_passed/$cc_total"; fi
[ "$cc_skipped" -gt 0 ] && cc="$cc,skipped:$cc_skipped"

# 5. Debug build of the app. Runs even when chaincore failed, so one gate shows all steps.
say "step app: gradle -p apps/android :app:assembleDebug"
( cd "$SRC" && gradle "${GRADLE_ARGS[@]}" -p apps/android :app:assembleDebug ) >>"$LOG" 2>&1
app_rc=$?
apk="$SRC/apps/android/app/build/outputs/apk/debug/app-debug.apk"
if [ "$app_rc" -eq 0 ] && [ -f "$apk" ]; then
  say "step app exit 0: $apk $(stat -c %s "$apk") bytes"; app=OK
else
  say "step app exit $app_rc"; app=FAIL
fi

# 6. App debug unit tests.
say "step apptests: gradle -p apps/android :app:testDebugUnitTest"
app_results="$SRC/apps/android/app/build/test-results/testDebugUnitTest"
( cd "$SRC" && gradle "${GRADLE_ARGS[@]}" -p apps/android :app:testDebugUnitTest ) >>"$LOG" 2>&1
at_rc=$?
counts=$(count_junit "$app_results")
read -r at_total at_failed at_skipped <<<"${counts:-0 0 0}"
at_passed=$(( at_total - at_failed - at_skipped ))
say "step apptests exit $at_rc: tests=$at_total failed=$at_failed skipped=$at_skipped"
if [ "$at_rc" -eq 0 ] && [ "$at_total" -gt 0 ]; then at="$at_passed/$at_total"; else at="FAIL:$at_passed/$at_total"; fi
[ "$at_skipped" -gt 0 ] && at="$at,skipped:$at_skipped"

# 7. Optional packaging proof with the same unprovisioned inputs, inside the same lock.
# Never copy APKs back, sign them, or invoke a publication or upload task.
if [ "$MODE" = unsigned ] && [ "$app" = OK ] && [ "$cc_rc" -eq 0 ] && [ "$at_rc" -eq 0 ]; then
  unsigned="$SRC/apps/android/app/build/outputs/apk/release/app-release-unsigned.apk"
  say "step unsigned package separation"
  if ! (
    cd "$SRC" || exit 1
    checker=apps/android/gradle/ci/check-apk.mjs
    forbid=(--forbid tryfolio --forbid privy)
    /usr/bin/node "$checker" --debug "$apk" "${forbid[@]}" &&
      gradle "${GRADLE_ARGS[@]}" -p apps/android :app:assembleRelease &&
      test -f "$unsigned" &&
      /usr/bin/node "$checker" --release "$unsigned" "${forbid[@]}" &&
      python3 -I - "$unsigned" <<'PY'
import re, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    if any(re.fullmatch(r"META-INF/[^/]+\.(RSA|DSA|EC|SF)", name, re.I) for name in archive.namelist()):
        raise SystemExit("STOP: release has JAR signature entries")
    with open(sys.argv[1], "rb") as raw:
        raw.seek(archive.start_dir - 16)
        if raw.read(16) == b"APK Sig Block 42":
            raise SystemExit("STOP: release has an APK signing block")
PY
  ) >>"$LOG" 2>&1; then
    say "STOP: unsigned release or package isolation check failed"
    result "$cc" FAIL "$at"
  fi
  debug_hash=$(sha256sum "$apk" | cut -d' ' -f1)
  unsigned_hash=$(sha256sum "$unsigned" | cut -d' ' -f1)
  result "$cc" "$app" "$at" " debug=$debug_hash unsigned=$unsigned_hash"
fi
result "$cc" "$app" "$at"
