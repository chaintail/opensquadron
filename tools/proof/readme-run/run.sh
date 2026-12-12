#!/usr/bin/env bash
# Start at a clean, named local branch. Only its history and the main baseline
# enter the bundle. No host git config, registry tokens or dependency tree.
set -euo pipefail
umask 077
driver="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$driver" rev-parse --show-toplevel)"
cd "$root"
head="$(git rev-parse --verify HEAD)"
branch="$(git symbolic-ref HEAD)"
test "$(id -u)" != 0
test "$(uname -s)" = Linux
test -z "$(git status --porcelain)"
git rev-parse --verify refs/heads/main >/dev/null
image="${QA08_IMAGE:-osq/verify-node24:tools}"
image="$(docker image inspect --format '{{.Id}}' "$image")"
results="$(mktemp -d "$(realpath "${QA08_RESULTS:-/tmp}")/osq-readme.XXXXXXXX")"
scratch="$(mktemp -d)"
name="osq-readme-$(basename "$scratch" | tr -cd 'a-zA-Z0-9')"
active=''
stage=prepare
function cleanup_readme_rehearsal() {
  rc=$?
  if [[ -n "$active" ]]; then docker stop -t 5 "$active" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
  verdict=PASS
  if [[ $rc -ne 0 ]]; then verdict=FAIL; fi
  printf '%s stage=%s head=%s image=%s\n' "$verdict" "$stage" "$head" "$image" > "$results/result.txt"
  (cd "$results"; find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
    sha256sum -c --status SHA256SUMS)
  printf '%s stage=%s head=%s sha=%s duration=%ss path=%s\n' "$verdict" "$stage" "$head" "$(sha256sum "$results/SHA256SUMS" | cut -d' ' -f1)" "$SECONDS" "$results"
}
trap cleanup_readme_rehearsal EXIT
trap 'exit 130' INT TERM
mkdir "$scratch/work"
{
  refs=(HEAD refs/heads/main)
  if [[ "$branch" != refs/heads/main ]]; then refs+=("$branch"); fi
  git bundle create "$scratch/source.bundle" "${refs[@]}"
  git bundle verify "$scratch/source.bundle"
  node "$driver/seed.mjs" "$root/package-lock.json" "$scratch/cache" "${QA08_CACHE:-}"
} > "$results/prepare.log" 2>&1

options=(run --pull=never --rm --network=none --user="$(id -u):$(id -g)" --cap-drop=ALL
  --security-opt=no-new-privileges --cpus=3 --memory=5g -e HOME=/tmp
  -v "$scratch/work:/work" -v "$driver:/driver:ro")
stage=install
active="$name-$stage"
docker "${options[@]}" --name "$active" -v "$scratch/source.bundle:/input/source.bundle:ro" \
  -v "$scratch/cache:/input/cache:ro" "$image" bash /driver/inner.sh "$stage" "$head" > "$results/$stage.log" 2>&1
active=''

# Mount only the exact installed Playwright shell revision. Neither the npm
# config nor the rest of the developer's browser cache enters the container.
stage=browser
{
  revision="$(node -e 'const b = JSON.parse(require("node:fs").readFileSync(process.argv[1])).browsers;
    const rev = b.find(x => x.name === "chromium-headless-shell")?.revision;
    if (!/^[0-9]+$/.test(rev)) process.exit(1); console.log(rev)' "$scratch/work/app/node_modules/playwright-core/browsers.json")"
  binary="chromium_headless_shell-$revision"
  browser="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}/$binary"
  test -x "$browser/chrome-headless-shell-linux64/chrome-headless-shell"
  echo "PASS browser=$binary"
} > "$results/$stage.log" 2>&1
for stage in check serve; do
  active="$name-$stage"
  docker "${options[@]}" --name "$active" \
    -v "$browser:/tmp/.cache/ms-playwright/$binary:ro" -v "$results:/evidence" \
    "$image" bash /driver/inner.sh "$stage" "$head" > "$results/$stage.log" 2>&1
  active=''
done
stage=complete
