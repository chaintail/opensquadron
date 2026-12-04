#!/usr/bin/env bash
# The format check must fail on a file that breaks the standard: 4:4:4 picture, no fast start, a loud
# full-scale tone. A check that has only seen passing files proves nothing.
# usage: selftest.sh <kit dir> <work dir>
set -euo pipefail
KIT="${1:?kit dir}"; WORK="${2:?work dir}"
. "$KIT/kit.env"; . "$KIT/lib.sh"
kit_path
B="$WORK/build"; mkdir -p "$B/tmp"; export TMPDIR="$B/tmp"
ffmpeg -hide_banner -loglevel error -y -f lavfi -i "testsrc2=s=640x360:r=25:d=1" -f lavfi -i "sine=f=440:d=1" \
  -c:v libx264 -profile:v high444 -pix_fmt yuv444p -c:a aac -ar 44100 -ac 1 "$B/bad.mp4"
if python3 -I "$KIT/check_format.py" "$B/bad.mp4" > "$B/bad-check.txt"; then
  echo "selftest: the check passed a bad file" >&2; exit 1
fi
echo "selftest: the check fails a bad file ($(grep -c '^FAIL' "$B/bad-check.txt") failed items)"
