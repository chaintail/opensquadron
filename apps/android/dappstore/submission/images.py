"""Read the supplied PNG streams. Never modify, resave or display an image."""
import hashlib
import io
import json
import struct
import sys
from PIL import Image


class ImageIssue(ValueError):
    """A fixed diagnostic about a failed review rule, free of input data."""


def require(ok, message):
    if not ok:
        raise ImageIssue(message)


def png(data, screenshot):
    # A still RGB/RGBA PNG with no text, EXIF, timestamps or trailing payload.
    require(data.startswith(b"\x89PNG\r\n\x1a\n"), "PNG required")
    offset, name = 8, None
    while offset < len(data):
        length, name = struct.unpack_from(">I4s", data, offset)
        require(name in {b"IHDR", b"IDAT", b"IEND", b"gAMA", b"cHRM", b"sRGB", b"pHYs", b"bKGD", b"sBIT", b"iCCP"},
                "unexpected PNG chunk or embedded metadata")
        offset += 12 + length
        if name == b"IEND":
            require(length == 0 and offset == len(data), "extra PNG data")
            break
    require(name == b"IEND", "PNG is incomplete")
    with Image.open(io.BytesIO(data), formats=["PNG"]) as frame:
        require(frame.width * frame.height <= 20_000_000, "image too large to review")
        require(frame.mode in ("RGB", "RGBA") and not frame.is_animated, "use a still RGB or RGBA PNG")
        frame.verify()
    with Image.open(io.BytesIO(data), formats=["PNG"]) as frame:
        frame.load()
        if frame.mode == "RGBA":
            require(frame.getextrema()[3] == (255, 255), "transparency detected")
        require(any(a != b for a, b in frame.getextrema()[:3]), "single-color image")
        if screenshot:
            w, h = frame.size
            require(min(w, h) * 16 == max(w, h) * 9, "expected 9:16 or 16:9")
        pixels = hashlib.sha256()
        for channel in ("R", "G", "B"):
            pixels.update(frame.getchannel(channel).tobytes())
        return frame.size, pixels.digest()


def inspect():
    sizes, hashes = [], set()
    while header := sys.stdin.buffer.read(4):
        count, = struct.unpack(">I", header)
        index = len(sizes)
        require(0 < count <= (3_000_000 if index >= 2 else 5_000_000), "invalid file size")
        size, digest = png(sys.stdin.buffer.read(count), index >= 2)
        if index == 0:
            require(size == (512, 512), "expected 512 by 512 icon")
        elif index == 1:
            require(size == (1200, 600), "expected 1200 by 600 banner")
        elif index > 2:
            require(size == sizes[2], "screenshot sizes differ")
        require(digest not in hashes, "duplicate image")
        sizes.append(size)
        hashes.add(digest)
    require(len(sizes) == 2 or 6 <= len(sizes) <= 10, "expected four to eight screenshots")
    return {"screenshots": len(sizes) - 2, "dimensions": sizes[2] if len(sizes) > 2 else None}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect()))
    except ImageIssue as exc:
        print(json.dumps({"error": str(exc)}))
    except (OSError, ValueError, SyntaxError, struct.error, Image.DecompressionBombError):
        print(json.dumps({"error": "invalid or unreadable PNG"}))
