"""
The card fonts: the OS Sans and OS Mono faces a card sets text in, cut down to the characters a card shows.

A card inlines its fonts as base64 (template.ts), and the full Onyx set (five OS Sans weights, two OS Mono
weights and Archivo) is about 506 kB of base64, over CARD_FONT_MAX_BYTES. A card uses four OS Sans weights
and OS Mono Regular (template.ts `usedFaces` picks them from the type roles), and its text is Basic Latin,
Latin-1 and a few punctuation marks, so the subsets here keep only those. Hinting is dropped; the layout
features the browser applies by default are kept, plus `tnum` for the card's tabular figures.

Input: packages/ui-tokens/fonts/*.ttf (the shipped OS Sans and OS Mono, already renamed modified fonts; their
copyright, licence and name records are kept). Output: the .woff2 files beside this script and coverage.json,
the code points every file maps (read back from each subset's cmap). cards.test.ts checks that every character
the fixture states render is in coverage.json.

Run from the repository root with fontTools 4.57 and brotli:  python3 packages/mcp/src/cards/fonts/subset.py
"""
import json
import os
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.normpath(os.path.join(HERE, "..", "..", "..", "..", "ui-tokens", "fonts"))

FACES = ["OSSans-Light", "OSSans-Regular", "OSSans-Semibold", "OSSans-Bold", "OSMono-Regular"]

# Basic Latin, Latin-1, thin and narrow no-break spaces, en and em dashes, curly quotes, bullet, ellipsis,
# up and down arrows, minus, less-or-equal and greater-or-equal.
UNICODES = (
    list(range(0x20, 0x7F))
    + list(range(0xA0, 0x100))
    + [0x2009, 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2026, 0x202F, 0x2191, 0x2193, 0x2212, 0x2264, 0x2265]
)


def main() -> int:
    options = subset.Options()
    options.flavor = "woff2"
    options.hinting = False
    options.layout_features = list(options.layout_features) + ["tnum"]
    options.name_IDs = ["*"]
    options.name_languages = ["*"]
    options.notdef_outline = True
    coverage = None
    for face in FACES:
        font = TTFont(os.path.join(SOURCE, face + ".ttf"), recalcTimestamp=False)
        sub = subset.Subsetter(options=options)
        sub.populate(unicodes=UNICODES)
        sub.subset(font)
        out = os.path.join(HERE, face + ".woff2")
        subset.save_font(font, out, options)
        mapped = sorted(TTFont(out).getBestCmap().keys())
        coverage = mapped if coverage is None else sorted(set(coverage) & set(mapped))
        print(f"{face}.woff2 {os.path.getsize(out)} bytes, {len(mapped)} code points")
    with open(os.path.join(HERE, "coverage.json"), "w", encoding="utf-8") as f:
        json.dump({"faces": FACES, "codePoints": coverage}, f, separators=(",", ":"))
        f.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
