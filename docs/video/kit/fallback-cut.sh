#!/usr/bin/env bash
# Fallback cut: renders the same file (same name, size, frame rate, length, codecs and loudness) with ffmpeg alone.
# No Python, no image files: cards are solid paper with the four-part mark drawn by drawbox, the phone is a
# plain ink rectangle. Used when render.sh fails.
# usage: fallback-cut.sh <kit dir> <work dir>
set -euo pipefail
KIT="${1:?kit dir}"; WORK="${2:?work dir}"
. "$KIT/kit.env"; . "$KIT/lib.sh"
kit_path
B="$WORK/build-fallback"; O="$WORK/out"
mkdir -p "$B/tmp" "$O"; export TMPDIR="$B/tmp"

kit_clip "$B/clip.mp4"
kit_audio "$B"

F="$KIT_FADE_S"
SX=$((KIT_W - 360 - KIT_SCREEN_W - 40 + 20)); SY=$(((KIT_H - KIT_SCREEN_H - 40) / 2 + 20))
mark() { # draws the mark as four boxes at x=$1 y=$2 into stream $3 -> $4
  echo "[$3]drawbox=x=$(($1+60)):y=$2:w=40:h=70:color=0x0E131D:t=fill,drawbox=x=$1:y=$(($2+60)):w=40:h=70:color=0x0E131D:t=fill,drawbox=x=$(($1+120)):y=$(($2+60)):w=40:h=70:color=0x0E131D:t=fill,drawbox=x=$(($1+60)):y=$(($2+120)):w=40:h=70:color=0x0E131D:t=fill[$4]"
}
KIT_INPUTS=(-f lavfi -i "color=c=$KIT_BG:s=${KIT_W}x${KIT_H}:r=$KIT_FPS:d=$KIT_INTRO_S"
            -i "$B/clip.mp4"
            -f lavfi -i "color=c=$KIT_BG:s=${KIT_W}x${KIT_H}:r=$KIT_FPS:d=$KIT_BODY_S"
            -f lavfi -i "color=c=$KIT_BG:s=${KIT_W}x${KIT_H}:r=$KIT_FPS:d=$KIT_OUTRO_S")
KIT_GRAPH="$(mark 880 380 0:v m0);
[m0]format=yuv420p,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_INTRO_S-$F)"):d=$F[v0];
[2:v]drawbox=x=$((SX-20)):y=$((SY-20)):w=$((KIT_SCREEN_W+40)):h=$((KIT_SCREEN_H+40)):color=0x0E131D:t=fill[bg];
[1:v]scale=${KIT_SCREEN_W}:${KIT_SCREEN_H},setsar=1[c];
[bg][c]overlay=$SX:$SY:shortest=1,format=yuv420p,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_BODY_S-$F)"):d=$F[v1];
$(mark 880 380 3:v m2);
[m2]format=yuv420p,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_OUTRO_S-$F)"):d=$F[v2];
[v0][v1][v2]concat=n=3:v=1:a=0,setsar=1[vout]"
kit_picture_encode "$B/picture.mp4"
kit_mux "$B/picture.mp4" "$B/master.wav" "$O/$KIT_OUT"
python3 -I "$KIT/check_format.py" "$O/$KIT_OUT" --expect-seconds "$(kit_total_s)" --out "$O/format-check.txt"
