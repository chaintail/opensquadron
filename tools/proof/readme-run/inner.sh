#!/usr/bin/env bash
set -euo pipefail
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
test "$(id -u)" != 0
cd /work
if [ "$1" = install ]; then
  git clone --quiet --branch main --no-tags /input/source.bundle app
  cd app
  git switch --detach --quiet "$2"
  test "$(git rev-parse HEAD)" = "$2"
  test ! -d node_modules
  test -z "$(git status --porcelain)"
  npm ci --offline --no-audit --no-fund --cache /input/cache
  test -x node_modules/.bin/vite
  test -z "$(git status --porcelain)"
  echo "PASS fresh install $2"
  exit 0
fi
cd app
test "$(git rev-parse HEAD)" = "$2"
if [ "$1" = check ]; then
  npm run verify -- --offline --receipt /evidence/verify.json
  npm -w @opensquadron/web run build
  test -s apps/web/dist/index.html
  git diff --exit-code --quiet
  echo "PASS verification and static build $2"
  exit 0
fi
test "$1" = serve
exec node /driver/serve.mjs
