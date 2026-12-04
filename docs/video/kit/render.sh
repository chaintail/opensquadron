#!/usr/bin/env bash
# Video kit render: intro card, phone frame around a capture, outro card, loudness pass, delivery encode,
# format check. Runs on the macOS render host, never on the control-plane box.
# usage: render.sh <kit dir> <work dir>      (the work dir holds build/ and out/)
set -euo pipefail
KIT="${1:?kit dir}"; WORK="${2:?work dir}"
. "$KIT/kit.env"; . "$KIT/lib.sh"
kit_path
B="$WORK/build"; O="$WORK/out"
mkdir -p "$B/tmp" "$B/cards" "$O"; export TMPDIR="$B/tmp"

python3 "$KIT/cards.py" "$B/cards" --fonts "$WORK/fonts" --screen "${KIT_SCREEN_W}x${KIT_SCREEN_H}"
. "$B/cards/layout.env"
kit_clip "$B/clip.mp4"
kit_audio "$B"

F="$KIT_FADE_S"
KIT_INPUTS=(-loop 1 -framerate "$KIT_FPS" -t "$KIT_INTRO_S" -i "$B/cards/intro.png"
            -i "$B/clip.mp4"
            -loop 1 -framerate "$KIT_FPS" -t "$KIT_BODY_S" -i "$B/cards/frame.png"
            -loop 1 -framerate "$KIT_FPS" -t "$KIT_OUTRO_S" -i "$B/cards/outro.png")
KIT_GRAPH="[0:v]fps=$KIT_FPS,format=yuv420p,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_INTRO_S-$F)"):d=$F[v0];
color=c=$KIT_BG:s=${KIT_W}x${KIT_H}:r=$KIT_FPS:d=$KIT_BODY_S[bg];
[1:v]scale=${KIT_SCREEN_W}:${KIT_SCREEN_H},setsar=1[c];
[bg][c]overlay=$SCREEN_X:$SCREEN_Y:shortest=1[b1];
[b1][2:v]overlay=0:0:format=auto,format=yuv420p,fps=$KIT_FPS,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_BODY_S-$F)"):d=$F[v1];
[3:v]fps=$KIT_FPS,format=yuv420p,fade=t=in:d=$F,fade=t=out:st=$(python3 -c "print($KIT_OUTRO_S-$F)"):d=$F[v2];
[v0][v1][v2]concat=n=3:v=1:a=0,setsar=1[vout]"
kit_picture_encode "$B/picture.mp4"
kit_mux "$B/picture.mp4" "$B/master.wav" "$O/$KIT_OUT"

"$KIT/selftest.sh" "$KIT" "$WORK"
python3 -I "$KIT/check_format.py" "$O/$KIT_OUT" --expect-seconds "$(kit_total_s)" --out "$O/format-check.txt"
