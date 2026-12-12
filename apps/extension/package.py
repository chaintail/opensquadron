"""Create an unpackable Chromium companion without test code or signing keys."""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile, ZipInfo
import json

FILES = ("bridge.js", "manifest.json", "policy.mjs", "popup.css", "popup.html", "popup.js", "wallet.js", "worker.mjs")
SOURCE = Path(__file__).resolve().parent / "companion"

def package(destination: Path) -> None:
    manifest = json.loads((SOURCE / "manifest.json").read_text())
    if manifest["permissions"] != ["activeTab", "scripting"] or "host_permissions" in manifest:
        raise RuntimeError("Review permission changes before packaging")
    with ZipFile(destination, "x") as bundle:
        for name in FILES:
            path = SOURCE / name
            if not path.is_file() or path.is_symlink():
                raise ValueError(name)
            entry = ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            bundle.writestr(entry, path.read_bytes())
    with ZipFile(destination) as packed:
        if tuple(packed.namelist()) != FILES or any(packed.read(n) != (SOURCE / n).read_bytes() for n in FILES):
            raise RuntimeError("Contents differ")
    print(sha256(destination.read_bytes()).hexdigest(), destination)

if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("output", type=Path)
    package(parser.parse_args().output)
