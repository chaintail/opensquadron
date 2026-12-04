# Video kit

Renders the fixed parts of every OpenSquadron cut video: an intro card, a phone frame around a screen capture, an outro card, a loudness pass and the delivery encode. Cut videos L-03a, L-03b and L-03c reuse it.

The kit renders on the macOS render host (`ssh dev-mac`), never on the control-plane box. All work stays under `/Volumes/Work/opensquadron-video`; nothing is written to `/tmp` there.

## Run

```
docs/video/kit/run-on-mac.sh              # kit render, falls back to the plain ffmpeg cut if the kit fails
docs/video/kit/run-on-mac.sh --fallback   # plain ffmpeg cut only
```

The driver checks that the volume has 50 GiB free, copies the kit and the Archivo font from `packages/ui-tokens/fonts` (SIL Open Font License 1.1, notice copied alongside), renders, and deletes its intermediates. What stays on the host: `kit/` (sources), `fonts/`, `out/kit-test.mp4` and `out/format-check.txt`.

## Files

| File | Job |
| --- | --- |
| `kit.env` | Size, frame rate, section lengths, loudness target, paper colour from the design tokens. |
| `cards.py` | Draws `intro.png`, `outro.png` and the phone frame (a full-canvas PNG with a transparent screen) with Pillow, from the tokens and the brand mark. |
| `lib.sh` | Shared steps: generated 390 by 844 test capture, generated two-tone bed, two-pass linear loudnorm, delivery mux. |
| `render.sh` | The kit render: cards, phone frame over the capture, concat with fades, loudness, encode, self-test, format check. |
| `fallback-cut.sh` | ffmpeg only, no Python and no image files. Renders the same file name, size, frame rate, length, codecs and loudness, with the mark drawn from boxes and a plain phone body. |
| `check_format.py` | Delivery format check. Exit 0 is PASS. |
| `selftest.sh` | Renders a file that breaks the standard and requires the check to fail on it. |
| `run-on-mac.sh` | Driver run from the control-plane box. |

## Using it for a cut

Replace the generated capture in `lib.sh` (`kit_clip`) with the real capture scaled to 390 by 844, pass real card text to `cards.py` (`--title`, `--tagline`, `--caption`, `--outro`, `--link`), replace the generated bed with the recorded narration, and give `check_format.py` the expected length. For a cut with a length cap (Cut 3 is 180 s at most) check the length with `ffprobe` as well.

## Delivery format

H.264 High profile, `yuv420p`, square pixels, 1920 by 1080 at 30 fps, AAC at 48 kHz stereo, `moov` before `mdat`. Master loudness -14 LUFS integrated, true peak at or under -1 dBTP. The loudness pass runs `loudnorm` in two passes in linear mode, aims the peak at -1.6 dBTP so the AAC encode stays under -1, and fails if `loudnorm` falls back to dynamic mode.

## Known limits

- The Mac ffmpeg has no `drawtext` or libass, so text is drawn into PNGs by `cards.py`; the fallback cut therefore carries no text.
- `cards.py` needs Pillow for the Mac's `/usr/bin/python3`; it is not isolated (`-I`) because Pillow sits in the user site directory there.
