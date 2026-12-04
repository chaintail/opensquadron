#!/usr/bin/env python3
"""Draw the still layers of the video kit: intro card, outro card and the phone frame.

Colours and fonts come from the design tokens (packages/ui-tokens). The phone frame is a
full-canvas PNG with a transparent screen hole, so a capture placed underneath shows through.

usage: cards.py <outdir> --fonts <dir holding Archivo.ttf> [--title T] [--tagline T]
                [--caption T] [--outro T] [--link T]
"""
import argparse
import os
import sys

from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
PAPER = (0xF1, 0xEE, 0xE6)
INK = (0x0E, 0x13, 0x1D)
MUTED = (0x43, 0x49, 0x57)
LINE = (0xBD, 0xB5, 0xA3)
YOU = (0x1D, 0x58, 0xD2)
SS = 2  # supersampling for smooth edges

MARK = [
    [(32, 5), (42, 25), (32, 20), (22, 25)],
    [(16, 22), (26, 42), (16, 37), (6, 42)],
    [(48, 22), (58, 42), (48, 37), (38, 42)],
    [(32, 39), (42, 59), (32, 54), (22, 59)],
]


def font(path, size, wght, wdth=100):
    f = ImageFont.truetype(path, size)
    try:
        axes = f.get_variation_axes()
        vals = []
        for a in axes:
            name = a.get("name", b"")
            name = name.decode() if isinstance(name, bytes) else str(name)
            low = name.lower()
            if "weight" in low:
                vals.append(max(a["minimum"], min(a["maximum"], wght)))
            elif "width" in low:
                vals.append(max(a["minimum"], min(a["maximum"], wdth)))
            else:
                vals.append(a["default"])
        f.set_variation_by_axes(vals)
    except Exception as exc:  # a static font has no axes; keep it as is
        print("font axes not applied:", exc, file=sys.stderr)
    return f


def draw_mark(d, x, y, size, fill):
    s = size / 64.0
    for poly in MARK:
        d.polygon([(x + px * s, y + py * s) for px, py in poly], fill=fill)


def centered(d, text, f, cy, fill, cx=W // 2):
    box = d.textbbox((0, 0), text, font=f)
    d.text((cx - (box[2] - box[0]) / 2 - box[0], cy - (box[3] - box[1]) / 2 - box[1]), text, font=f, fill=fill)


def card(path_font, title, line, foot):
    im = Image.new("RGB", (W, H), PAPER)
    d = ImageDraw.Draw(im)
    draw_mark(d, W // 2 - 70, 250, 140, INK)
    centered(d, title, font(path_font, 120, 720, 100), 520, INK)
    d.rectangle([W // 2 - 60, 610, W // 2 + 60, 614], fill=YOU)
    centered(d, line, font(path_font, 44, 420, 100), 690, MUTED)
    if foot:
        centered(d, foot, font(path_font, 30, 560, 100), 900, INK)
    return im


def phone_frame(path_font, caption, sw, sh):
    big = Image.new("RGBA", (W * SS, H * SS), PAPER + (255,))
    d = ImageDraw.Draw(big)
    bezel = 20
    pw, ph = sw + 2 * bezel, sh + 2 * bezel
    px = W - 360 - pw
    py = (H - ph) // 2
    d.rounded_rectangle([px * SS, py * SS, (px + pw) * SS, (py + ph) * SS], radius=64 * SS, fill=INK + (255,))
    hole = Image.new("L", big.size, 0)
    ImageDraw.Draw(hole).rounded_rectangle(
        [(px + bezel) * SS, (py + bezel) * SS, (px + bezel + sw) * SS, (py + bezel + sh) * SS],
        radius=46 * SS,
        fill=255,
    )
    alpha = big.getchannel("A")
    alpha = Image.composite(Image.new("L", big.size, 0), alpha, hole)
    big.putalpha(alpha)
    d = ImageDraw.Draw(big)
    # speaker slot over the screen top
    d.rounded_rectangle(
        [(px + pw // 2 - 50) * SS, (py + 6) * SS, (px + pw // 2 + 50) * SS, (py + 14) * SS], radius=4 * SS, fill=(60, 66, 78, 255)
    )
    # caption block on the left
    draw_mark(d, 150 * SS, 330 * SS, 96 * SS, INK)
    cap = font(path_font, 84 * SS, 700, 100)
    lines = caption.split("|")
    y = 480 * SS
    for ln in lines:
        d.text((150 * SS, y), ln, font=cap, fill=INK)
        y += 100 * SS
    d.rectangle([150 * SS, y + 20 * SS, 270 * SS, y + 24 * SS], fill=YOU)
    return big.resize((W, H), Image.LANCZOS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("outdir")
    ap.add_argument("--fonts", required=True)
    ap.add_argument("--title", default="OpenSquadron")
    ap.add_argument("--tagline", default="A multisig that runs a treasury")
    ap.add_argument("--caption", default="Approve|on your phone")
    ap.add_argument("--outro", default="Every signature is on the Proof page")
    ap.add_argument("--link", default="opensquadron")
    ap.add_argument("--screen", default="416x900")
    a = ap.parse_args()
    ttf = os.path.join(a.fonts, "Archivo.ttf")
    if not os.path.isfile(ttf):
        sys.exit("Archivo.ttf not found in " + a.fonts)
    os.makedirs(a.outdir, exist_ok=True)
    sw, sh = (int(v) for v in a.screen.split("x"))
    card(ttf, a.title, a.tagline, "").save(os.path.join(a.outdir, "intro.png"))
    card(ttf, a.title, a.outro, a.link).save(os.path.join(a.outdir, "outro.png"))
    phone_frame(ttf, a.caption, sw, sh).save(os.path.join(a.outdir, "frame.png"))
    bezel, right = 20, 360
    px = W - right - (sw + 2 * bezel)
    py = (H - (sh + 2 * bezel)) // 2
    with open(os.path.join(a.outdir, "layout.env"), "w") as fh:
        fh.write("SCREEN_X=%d\nSCREEN_Y=%d\n" % (px + bezel, py + bezel))
    print("cards written to", a.outdir)


if __name__ == "__main__":
    main()
