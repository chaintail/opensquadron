#!/usr/bin/env python3
"""Delivery format check for a kit render. Exit 0 on PASS, 1 on FAIL.

Owner delivery standard: H.264 High profile, yuv420p, square pixels, AAC, moov atom before mdat
(fast start). Kit specifics: 1920x1080 at 30 fps, 48 kHz stereo, master -14 LUFS integrated with a
true peak at or under -1 dBTP, picture and sound of the same length.

usage: check_format.py <file> [--expect-seconds N] [--out report.txt]
"""
import argparse
import json
import re
import struct
import subprocess
import sys

LUFS, LUFS_TOL, TP_MAX = -14.0, 1.0, -1.0


def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True)


def top_level_boxes(path):
    out, pos = [], 0
    with open(path, "rb") as fh:
        fh.seek(0, 2)
        size = fh.tell()
        while pos + 8 <= size:
            fh.seek(pos)
            n, kind = struct.unpack(">I4s", fh.read(8))
            if n == 1:
                n = struct.unpack(">Q", fh.read(8))[0]
            elif n == 0:
                n = size - pos
            out.append(kind.decode("latin1"))
            if n < 8:
                break
            pos += n
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("file")
    ap.add_argument("--expect-seconds", type=float)
    ap.add_argument("--out")
    a = ap.parse_args()

    results = []

    def check(name, ok, detail):
        results.append((name, bool(ok), detail))

    p = run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", a.file])
    if p.returncode != 0:
        check("ffprobe reads the file", False, p.stderr.strip()[:200])
        info = {"streams": [], "format": {}}
    else:
        info = json.loads(p.stdout)
    vs = [s for s in info["streams"] if s.get("codec_type") == "video"]
    au = [s for s in info["streams"] if s.get("codec_type") == "audio"]
    check("one video and one audio stream", len(vs) == 1 and len(au) == 1, "%d video, %d audio" % (len(vs), len(au)))
    if vs and au:
        v, s = vs[0], au[0]
        check("video codec h264", v.get("codec_name") == "h264", v.get("codec_name"))
        check("profile High", v.get("profile") == "High", v.get("profile"))
        check("pixel format yuv420p", v.get("pix_fmt") == "yuv420p", v.get("pix_fmt"))
        check("size 1920x1080", (v.get("width"), v.get("height")) == (1920, 1080), "%sx%s" % (v.get("width"), v.get("height")))
        check("square pixels (SAR 1:1)", v.get("sample_aspect_ratio", "1:1") == "1:1", v.get("sample_aspect_ratio", "unset"))
        check("30 fps constant", v.get("r_frame_rate") == "30/1" and v.get("avg_frame_rate") == "30/1", "%s avg %s" % (v.get("r_frame_rate"), v.get("avg_frame_rate")))
        check("audio codec aac", s.get("codec_name") == "aac", s.get("codec_name"))
        check("audio 48000 Hz stereo", (s.get("sample_rate"), s.get("channels")) == ("48000", 2), "%s Hz, %s ch" % (s.get("sample_rate"), s.get("channels")))
        vd = float(v.get("duration") or info["format"].get("duration") or 0)
        ad = float(s.get("duration") or 0)
        check("picture and sound within 0.1 s", abs(vd - ad) <= 0.1, "video %.3f s, audio %.3f s" % (vd, ad))
        if a.expect_seconds is not None:
            check("length %.2f s +- 0.1" % a.expect_seconds, abs(vd - a.expect_seconds) <= 0.1, "%.3f s" % vd)
    try:
        boxes = top_level_boxes(a.file)
        check("moov before mdat (fast start)", "moov" in boxes and "mdat" in boxes and boxes.index("moov") < boxes.index("mdat"), " ".join(boxes))
    except OSError as exc:
        check("moov before mdat (fast start)", False, str(exc))

    e = run(["ffmpeg", "-hide_banner", "-nostats", "-i", a.file, "-af", "ebur128=peak=true", "-f", "null", "-"])
    tail = e.stderr[e.stderr.rfind("Summary:"):] if "Summary:" in e.stderr else ""
    mi = re.search(r"I:\s+(-?[\d.]+) LUFS", tail)
    mp = re.search(r"Peak:\s+(-?[\d.]+) dBFS", tail)
    if mi and mp:
        li, tp = float(mi.group(1)), float(mp.group(1))
        check("integrated loudness -14 LUFS +- 1", abs(li - LUFS) <= LUFS_TOL, "%.1f LUFS" % li)
        check("true peak at or under -1 dBTP", tp <= TP_MAX, "%.1f dBTP" % tp)
    else:
        check("loudness measured", False, "no ebur128 summary")

    ok = all(r[1] for r in results)
    lines = ["%s  %s  (%s)" % ("PASS" if r[1] else "FAIL", r[0], r[2]) for r in results]
    lines.append("RESULT: " + ("PASS" if ok else "FAIL"))
    lines.append("file: " + a.file)
    text = "\n".join(lines) + "\n"
    sys.stdout.write(text)
    if a.out:
        with open(a.out, "w") as fh:
            fh.write(text)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
