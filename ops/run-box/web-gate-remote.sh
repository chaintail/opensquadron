#!/usr/bin/env bash
# Box half of the web gate. web-gate.sh copies this file to ~/opensquadron-ci/web-<name>/gate/
# on run-box and runs it there over ssh:
#
#   bash ~/opensquadron-ci/web-<name>/gate/web-gate-remote.sh run <name> <log> [suite ...]
#
# Expects the sources under ~/opensquadron-ci/web-<name>/src (same layout as the repository).
# Everything goes to <log>; stdout carries exactly one line:
#   RESULT suites=<passed>/<total> tests=<passed>/<total> failed=<names>|-|not-run:<why>
#
# A suite is one folder under apps/web/src/features/ or apps/web/src/panels/ that holds a
# Playwright config (playwright*.config.ts) or a node check script (*.check.ts) one level down,
# or that holds e2e specs only, which the broad config (the one whose testDir is not ".", today
# features/connect/e2e) runs; each suite runs only its own folder's specs. A panel named like a
# feature is suite panel-<name>. With no suite names: typecheck plus every suite found. Suites
# whose dev server lacks --bypass-lock run one after another (Vite allows one per source tree).
#
# Limits: one of two slot locks (~/opensquadron-ci/locks/web-gate-slot{1,2}.lock), so at most
# two web gates run at once; the Android gate's lock is not taken. npm ci, the browser install
# and the suites run in a systemd user scope with CPUQuota=OSQ_WEB_CPUS*100% (default 6 CPUs),
# at most OSQ_WEB_PARALLEL (3) suites at once, Playwright workers at most CPUS/PARALLEL (2).
# Suite ports are fixed in the configs, so each step holds the lock web-port-<port>.lock and
# waits until nothing listens there: two gates never share a dev server.
set -uo pipefail

MODE="$1"; NAME="$2"; LOG="$3"; shift 3
SUITES=("$@")
CI="$HOME/opensquadron-ci"
ROOT="$CI/web-$NAME"
SRC="$ROOT/src"
W="$SRC/.web-gate"           # per-run outputs; the next rsync --delete clears it
LOCKS="$CI/locks"
CPUS=${OSQ_WEB_CPUS:-6}
PAR=${OSQ_WEB_PARALLEL:-3}
MAXW=$(( CPUS / PAR )); [ "$MAXW" -ge 1 ] || MAXW=1
LOCK_WAIT=${OSQ_LOCK_WAIT:-1800}
MIN_FREE_GIB=${OSQ_MIN_FREE_GIB:-20}
SUITE_TIMEOUT=${OSQ_WEB_SUITE_TIMEOUT:-900}
NPM_CACHE="$CI/npm-cache"

say() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >>"$LOG"; }
result() { say "result suites=$1 tests=$2 failed=$3"; echo "RESULT suites=$1 tests=$2 failed=$3"; exit 0; }

if [ "$MODE" = run ]; then
  mkdir -p "$(dirname "$LOG")" "$LOCKS"
  : >"$LOG"
  say "web gate $NAME on $(hostname) as $(id -un); suites: ${SUITES[*]:-all}"

  free_gib=$(df -P -BG "$CI" | awk 'NR==2 {sub("G","",$4); print $4}')
  say "free disk under $CI: ${free_gib} GiB (minimum ${MIN_FREE_GIB})"
  [ "${free_gib:-0}" -ge "$MIN_FREE_GIB" ] || { say "STOP: less than ${MIN_FREE_GIB} GiB free"; result 0/0 0/0 "not-run:disk-${free_gib}GiB"; }

  t0=$(date +%s); slot=""
  say "waiting for a web gate slot (up to ${LOCK_WAIT}s)"
  while [ -z "$slot" ]; do
    for s in 1 2; do
      exec {fd}>>"$LOCKS/web-gate-slot$s.lock"
      if flock -n "$fd"; then slot=$s; break; fi
      exec {fd}>&-
    done
    [ -n "$slot" ] && break
    [ $(( $(date +%s) - t0 )) -lt "$LOCK_WAIT" ] || { say "STOP: both web gate slots busy after ${LOCK_WAIT}s"; result 0/0 0/0 not-run:lock-held; }
    sleep 10
  done
  say "slot $slot acquired after $(( $(date +%s) - t0 ))s"

  cap=()
  if systemd-run --user --scope --quiet -p CPUQuota=$(( CPUS * 100 ))% true >/dev/null 2>&1; then
    cap=(systemd-run --user --scope --quiet -p "CPUQuota=$(( CPUS * 100 ))%" --)
    say "cpu cap: systemd user scope CPUQuota=$(( CPUS * 100 ))%"
  else
    say "cpu cap: no systemd user scope; only workers=$MAXW x $PAR suites and nice"
  fi
  "${cap[@]}" nice -n 10 bash "$0" inner "$NAME" "$LOG" "${SUITES[@]}"
  rc=$?
  [ "$rc" -eq 0 ] || say "inner exit $rc"
  exit "$rc"
fi

[ "$MODE" = inner ] || { echo "mode must be run" >&2; exit 2; }
cd "$SRC" || result 0/0 0/0 not-run:no-src
mkdir -p "$W/tmp"
export TMPDIR="$W/tmp"

# Kill whatever a suite left behind when the gate stops early.
trap 'pkill -KILL -P $$ 2>/dev/null' EXIT

# 1. Node and dependencies.
node_v=$(node --version 2>/dev/null)
say "node $node_v, npm $(npm --version 2>/dev/null)"
case "$node_v" in v24.*) ;; *) say "STOP: Node 24 required"; result 0/0 0/0 "not-run:node-${node_v:-missing}";; esac
say "step npm ci (cache $NPM_CACHE)"
t=$(date +%s)
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --cache "$NPM_CACHE" --prefer-offline --no-audit --no-fund --loglevel=warn >>"$LOG" 2>&1 \
  || { say "STOP: npm ci failed"; result 0/1 0/0 not-run:npm-ci; }
say "npm ci done in $(( $(date +%s) - t ))s"

# 2. Browser: the Chromium build of the locked Playwright, in ~/.cache/ms-playwright. The configs
# that look for Google Chrome (CHROME, CHROME_PATH, /usr/bin/google-chrome, channel "chrome") get
# this Chromium through CHROME and CHROME_PATH; the box has no Google Chrome.
PW="$SRC/node_modules/.bin/playwright"
"$PW" install chromium >>"$LOG" 2>&1 || { say "STOP: playwright install chromium failed"; result 0/1 0/0 not-run:browser; }
CHROME=$(node -e 'import("playwright-core").then(m => console.log(m.chromium.executablePath()))' 2>>"$LOG")
[ -x "$CHROME" ] || { say "STOP: no Chromium at '$CHROME'"; result 0/1 0/0 not-run:browser; }
export CHROME CHROME_PATH="$CHROME"
say "playwright $("$PW" --version 2>/dev/null); chromium $("$CHROME" --version 2>/dev/null) at $CHROME"

# 3. Suites.
declare -A STEPS=()
ORDER=()
add_step() { [ -n "${STEPS[$1]:-}" ] || ORDER+=("$1"); STEPS[$1]+="$2"$'\n'; }
broad=""
for c in $(find apps/web/src/features apps/web/src/panels -mindepth 3 -maxdepth 3 -name 'playwright*.config.ts' | sort); do
  grep -qE 'testDir: *"\."' "$c" || { broad=$c; break; }
done
for d in $(find apps/web/src/features apps/web/src/panels -mindepth 1 -maxdepth 1 -type d | sort); do
  n=$(basename "$d")
  case "$d" in apps/web/src/panels/*) [ -n "${STEPS[$n]:-}" ] && n="panel-$n";; esac
  cfgs=$(find "$d" -mindepth 2 -maxdepth 2 -name 'playwright*.config.ts' | sort)
  for c in $cfgs; do
    if [ "$c" = "$broad" ]; then add_step "$n" "pw $c $(dirname "$c")/"; else add_step "$n" "pw $c -"; fi
  done
  for k in $(find "$d" -mindepth 2 -maxdepth 2 -name '*.check.ts' | sort); do add_step "$n" "node $k -"; done
  if [ -z "$cfgs" ] && [ -n "$broad" ]; then
    for sd in $(find "$d" -mindepth 2 -maxdepth 2 -path '*/e2e/*.spec.ts' -printf '%h\n' | sort -u); do
      add_step "$n" "pw $broad $sd/"
    done
  fi
done
# The app shell sits outside both scanner roots. Its own config selects the session
# checks and limits them to one worker. Keep it out of Connect's feature glob.
shell_config=apps/web/src/app/e2e/playwright.config.ts
[ -f "$shell_config" ] && add_step shell-session "pw $shell_config -"
# The consolidated browser suite under apps/web/e2e (QA-01): the fixture flows as suite e2e, and the
# offline LiteSVM rehearsal approve, which serves a production build, as suite e2e-rehearsal.
[ -f apps/web/e2e/playwright.config.ts ] && add_step e2e "pw apps/web/e2e/playwright.config.ts -"
if [ -f apps/web/e2e/playwright.rehearsal.config.ts ]; then
  add_step e2e-rehearsal "build @opensquadron/web -"
  add_step e2e-rehearsal "pw apps/web/e2e/playwright.rehearsal.config.ts -"
fi
if [ "${#SUITES[@]}" -eq 0 ]; then RUN=(typecheck "${ORDER[@]}"); else RUN=("${SUITES[@]}"); fi
say "suites found: ${ORDER[*]}"
say "suites to run: ${RUN[*]} (at most $PAR at once, workers <= $MAXW)"

port_of() {
  local config=$1
  # Shell imports Connect's server. Both must hold the same lock across run-box gates.
  [ "$config" != "$shell_config" ] || config=apps/web/src/features/connect/e2e/playwright.config.ts
  grep -oE '(^|[^A-Za-z])(PORT|port)[^0-9]{0,60}[0-9]{4,5}' "$config" | grep -oE '[0-9]{4,5}$' | head -1
}
workers_of() {
  local w; w=$(grep -oE '^\s*workers: *[0-9]+' "$1" | grep -oE '[0-9]+$' | head -1)
  [ -n "$w" ] && [ "$w" -lt "$MAXW" ] && echo "$w" || echo "$MAXW"
}

run_step() {   # <suite> <idx> <kind> <file> <filter> ; prints "rc passed total"
  local s=$1 i=$2 kind=$3 file=$4 filter=$5 out="$W/$1" port pfd t rc p=0 n=0 k=0 tp tp_line
  if [ "$kind" = build ]; then
    echo "== step $i: build $file $(date -u +%H:%M:%SZ)" >>"$out/log"
    timeout -k 30 "$SUITE_TIMEOUT" npm run build -w "$file" </dev/null >>"$out/log" 2>&1; rc=$?
    echo "== step $i exit $rc $(date -u +%H:%M:%SZ)" >>"$out/log"
    echo "$rc 0 0"; return
  fi
  port=$(port_of "$file")
  if [ -n "$port" ]; then
    exec {pfd}>>"$LOCKS/web-port-$port.lock"
    flock -w "$LOCK_WAIT" "$pfd" || { echo "port $port lock held" >>"$out/log"; echo "1 0 0"; return; }
    t=$(date +%s)
    while ss -ltnH "( sport = :$port )" 2>/dev/null | grep -q .; do
      [ $(( $(date +%s) - t )) -lt 300 ] || { echo "STOP: port $port still in use by another program" >>"$out/log"; echo "1 0 0"; return; }
      sleep 5
    done
  fi
  echo "== step $i: $kind $file filter=$filter port=${port:-?} $(date -u +%H:%M:%SZ)" >>"$out/log"
  if [ "$kind" = pw ]; then
    local args=(test -c "$file" --workers="$(workers_of "$file")" --reporter=list,json --output="$out/results-$i")
    [ "$filter" = - ] || args+=("$filter")
    PLAYWRIGHT_JSON_OUTPUT_FILE="$out/report-$i.json" PLAYWRIGHT_JSON_OUTPUT_NAME="$out/report-$i.json" \
      SHOTS="$out/shots-$i" timeout -k 30 "$SUITE_TIMEOUT" "$PW" "${args[@]}" </dev/null >>"$out/log" 2>&1 &
    tp=$!; wait "$tp"; rc=$?
    # Tests skipped by the spec itself (test.skip for one project) are not counted.
    read -r p n k < <(node -e '
      try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).stats;
            console.log((s.expected + s.flaky) + " " + (s.expected + s.flaky + s.unexpected) + " " + s.skipped); }
      catch { console.log("0 0 0"); }' "$out/report-$i.json")
    echo "== step $i skipped by the spec: $k" >>"$out/log"
  else
    timeout -k 30 "$SUITE_TIMEOUT" node "$file" "$out/shots-$i" </dev/null >"$out/check-$i.out" 2>&1 &
    tp=$!; wait "$tp"; rc=$?
    cat "$out/check-$i.out" >>"$out/log"
    tp_line=$(grep -m1 -E '^[0-9]+ of [0-9]+ checks passed' "$out/check-$i.out")
    if [ -n "$tp_line" ]; then read -r p _ n _ <<<"$tp_line"
    else p=$(grep -cE '^PASS .' "$out/check-$i.out"); n=$(( p + $(grep -cE '^FAIL [^0-9]' "$out/check-$i.out") )); fi
  fi
  pkill -KILL -g "$tp" 2>/dev/null
  [ "$rc" -eq 124 ] && echo "STOP: step timed out after ${SUITE_TIMEOUT}s" >>"$out/log"
  echo "== step $i exit $rc: $p/$n $(date -u +%H:%M:%SZ)" >>"$out/log"
  echo "$rc $p $n"
}

run_suite() {   # <suite> ; writes $W/<suite>.res = "ok|fail passed total seconds"
  local s=$1 out="$W/$1" t0 rc=0 p=0 n=0 i=0 kind file filter r sp sn
  mkdir -p "$out"; : >"$out/log"; t0=$(date +%s)
  if [ "$s" = typecheck ]; then
    timeout -k 30 "$SUITE_TIMEOUT" npm run typecheck -w @opensquadron/web </dev/null >>"$out/log" 2>&1; rc=$?
  elif [ -z "${STEPS[$s]:-}" ]; then
    echo "STOP: no suite named $s (found: ${ORDER[*]})" >>"$out/log"; rc=1
  else
    while read -r kind file filter; do
      [ -n "$kind" ] || continue
      i=$(( i + 1 ))
      read -r r sp sn < <(run_step "$s" "$i" "$kind" "$file" "$filter")
      p=$(( p + sp )); n=$(( n + sn ))
      if [ "$kind" = build ]; then [ "$r" -eq 0 ] || rc=1; continue; fi
      [ "$r" -eq 0 ] && [ "$sn" -gt 0 ] && [ "$sp" -eq "$sn" ] || rc=1
    done <<<"${STEPS[$s]}"
  fi
  if [ "$rc" -eq 0 ]; then r=ok; else r=fail; fi
  echo "$r $p $n $(( $(date +%s) - t0 ))" >"$W/$s.res"
}

# Vite 8 refuses a second dev server per source tree (lock in node_modules/.vite/lock) unless it
# is started with --bypass-lock, which only some suites pass. Suites with a step that starts Vite
# without it run one after another in one lane (one of the PAR slots); the others share the rest.
needs_lane() {
  local kind file filter
  [ -n "${STEPS[$1]:-}" ] || return 1
  while read -r kind file filter; do
    [ -n "$kind" ] && [ "$kind" != build ] || continue
    grep -q -- '--bypass-lock' "$file" || return 0
  done <<<"${STEPS[$1]}"
  return 1
}
LANE=(); FREE=()
for s in "${RUN[@]}"; do
  if [ "$s" != typecheck ] && needs_lane "$s"; then LANE+=("$s"); else FREE+=("$s"); fi
done
say "one at a time (Vite lock): ${LANE[*]:-none}; alongside: ${FREE[*]:-none}"
if [ "${#LANE[@]}" -gt 0 ]; then
  ( for s in "${LANE[@]}"; do say "start $s"; run_suite "$s"; done ) &
fi
for s in "${FREE[@]}"; do
  while [ "$(jobs -rp | wc -l)" -ge "$PAR" ]; do wait -n; done
  say "start $s"
  run_suite "$s" &
done
wait

sp=0; st=0; tp=0; tt=0; failed=()
for s in "${RUN[@]}"; do
  read -r r p n secs <"$W/$s.res" 2>/dev/null || { r=fail; p=0; n=0; secs=0; }
  st=$(( st + 1 )); tp=$(( tp + p )); tt=$(( tt + n ))
  if [ "$r" = ok ]; then sp=$(( sp + 1 )); else failed+=("$s"); fi
  say "suite $s: $r tests=$p/$n ${secs}s"
done
for s in "${RUN[@]}"; do
  { echo; echo "######## suite $s"; cat "$W/$s/log" 2>/dev/null; } >>"$LOG"
done
f=$(IFS=,; echo "${failed[*]}")
result "$sp/$st" "$tp/$tt" "${f:--}"
