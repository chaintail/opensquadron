#!/usr/bin/env bash
# Driver, run from the control-plane box: copies the kit to the render host, renders there, falls back to the
# plain ffmpeg cut if the kit fails, and leaves only kit sources, the rendered file and its format-check result.
# usage: run-on-mac.sh [--fallback]        (--fallback skips the kit and runs the fallback cut)
# env:   KIT_HOST (default dev-mac)
set -euo pipefail
HOST="${KIT_HOST:-dev-mac}"
ROOT="/Volumes/Work/opensquadron-video"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
FONTS="$REPO/packages/ui-tokens/fonts"
MODE="${1:-kit}"

# The render host is shared: the volume must hold 50 GiB before anything is written.
FREE_GIB="$(ssh "$HOST" "df -g /Volumes/Work | awk 'NR==2{print \$4}'")"
if [ "${FREE_GIB:-0}" -lt 50 ]; then echo "only ${FREE_GIB:-0} GiB free on /Volumes/Work, need 50" >&2; exit 2; fi
echo "free on /Volumes/Work: $FREE_GIB GiB"

ssh "$HOST" "mkdir -p '$ROOT/kit' '$ROOT/fonts' '$ROOT/out'"
rsync -a --delete --exclude 'node_modules' "$HERE/" "$HOST:$ROOT/kit/"
rsync -a "$FONTS/Archivo.ttf" "$FONTS/OFL-Archivo.txt" "$HOST:$ROOT/fonts/"

ran=kit
if [ "$MODE" = "--fallback" ]; then
  ssh "$HOST" "bash '$ROOT/kit/fallback-cut.sh' '$ROOT/kit' '$ROOT'" ; ran=fallback
elif ! ssh "$HOST" "bash '$ROOT/kit/render.sh' '$ROOT/kit' '$ROOT'"; then
  echo "kit render failed; running the fallback cut" >&2
  ssh "$HOST" "bash '$ROOT/kit/fallback-cut.sh' '$ROOT/kit' '$ROOT'" ; ran=fallback
fi
echo "render path: $ran"
ssh "$HOST" "echo 'render path: $ran' >> '$ROOT/out/format-check.txt'"

# Leave only the kit sources, the fonts the kit reads, the rendered file and its check result.
ssh "$HOST" "find /Volumes/Work/opensquadron-video/build /Volumes/Work/opensquadron-video/build-fallback -delete 2>/dev/null; ls -la /Volumes/Work/opensquadron-video /Volumes/Work/opensquadron-video/out"
