#!/usr/bin/env python3
"""Writes the shell registry of the iOS app from its folders, and keeps the shell's brand assets
in step with packages/ui-tokens/brand.

    registry.py generate   run by xcodegen before it reads the folders (options.preGenCommand)
    registry.py check      run by the build: fails when the folders changed since xcodegen ran
    registry.py print      prints the registry text

generate writes, only when the content changed:
  App/Shell/Generated/ShellRegistry.swift   one entry per App/Features/<Name>/<Name>Feature.swift
                                            (type <Name>Feature) and per App/Panels/<id>/<Id>Panel.swift
                                            (type <Id>Panel, id from DetailPanelId.json, in its order),
                                            and the https link host from docs/decisions/owner.json
  App/Shell/Assets.xcassets/AppIcon.appiconset/AppIcon.png   from packages/ui-tokens/brand
  App/Shell/Assets.xcassets/BrandMark.imageset/{mark,mark-night}.svg  from packages/ui-tokens/brand

It also checks that project.yml's bundle id is the owner's iOS bundle id (decision "appId").
Standard library only; nothing is deleted.
"""

import json
import re
import sys
from pathlib import Path

IOS = Path(__file__).resolve().parents[3]
REPO = IOS.parents[1]
APP = IOS / "App"
SHELL = APP / "Shell"
GENERATED = SHELL / "Generated" / "ShellRegistry.swift"
ASSETS = SHELL / "Assets.xcassets"
PANEL_IDS = REPO / "packages/contracts/schema/core/DetailPanelId.json"
OWNER = REPO / "docs/decisions/owner.json"
BRAND_DIR = REPO / "packages/ui-tokens/brand"
BRAND_ICON = BRAND_DIR / "app-icon-1024.png"
BRAND_MARK_LIGHT = BRAND_DIR / "mark.svg"
BRAND_MARK_DARK = BRAND_DIR / "mark-night.svg"
PROJECT = IOS / "project.yml"

NAME = re.compile(r"^[A-Z][A-Za-z0-9]*$")


class Problem(Exception):
    pass


def declares(source: Path, type_name: str) -> bool:
    text = source.read_text(encoding="utf-8")
    pattern = r"\b(?:struct|enum|(?:final\s+)?class)\s+" + re.escape(type_name) + r"\b"
    return re.search(pattern, text) is not None


def features(root: Path) -> list:
    folder = root / "Features"
    out = []
    if not folder.is_dir():
        return out
    for entry in sorted(folder.iterdir(), key=lambda p: p.name):
        if not entry.is_dir():
            continue
        if not NAME.match(entry.name):
            raise Problem(f"App/Features/{entry.name}: folder names are UpperCamelCase")
        type_name = f"{entry.name}Feature"
        source = entry / f"{type_name}.swift"
        if not source.is_file():
            raise Problem(f"App/Features/{entry.name} has no {type_name}.swift")
        if not declares(source, type_name):
            raise Problem(f"App/Features/{entry.name}/{type_name}.swift must declare {type_name}")
        out.append(type_name)
    return out


def panel_order(path: Path) -> list:
    schema = json.loads(path.read_text(encoding="utf-8"))
    order = schema.get("enum")
    if not isinstance(order, list) or not all(isinstance(x, str) for x in order):
        raise Problem(f"{path.relative_to(REPO)} has no string enum")
    return order


def panels(root: Path, order: list) -> list:
    folder = root / "Panels"
    found = {}
    if folder.is_dir():
        for entry in sorted(folder.iterdir(), key=lambda p: p.name):
            if not entry.is_dir():
                continue
            if entry.name not in order:
                raise Problem(f"App/Panels/{entry.name}: not a DetailPanelId; known ids are {', '.join(order)}")
            type_name = entry.name[:1].upper() + entry.name[1:] + "Panel"
            source = entry / f"{type_name}.swift"
            if not source.is_file():
                raise Problem(f"App/Panels/{entry.name} has no {type_name}.swift")
            if not declares(source, type_name):
                raise Problem(f"App/Panels/{entry.name}/{type_name}.swift must declare {type_name}")
            found[entry.name] = type_name
    return [found[i] for i in order if i in found]


def decision(key: str) -> dict:
    """The owner's answer once given, otherwise the default; either is an object."""
    data = json.loads(OWNER.read_text(encoding="utf-8"))
    for d in data.get("decisions", []):
        if d.get("key") == key:
            value = d.get("answer") if d.get("answered") and d.get("answer") is not None else d.get("default")
            if not isinstance(value, dict):
                raise Problem(f"docs/decisions/owner.json decision {key} has no object value")
            return value
    raise Problem(f'docs/decisions/owner.json has no decision with key "{key}"')


def swift_string(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def registry_text(root: Path = APP) -> str:
    order = panel_order(PANEL_IDS)
    host = decision("domain").get("host")
    if not isinstance(host, str) or not host:
        raise Problem('docs/decisions/owner.json decision "domain" has no host')
    lines = [
        "// Generated by App/Shell/Scripts/registry.py from the App/Features and App/Panels folders",
        "// when xcodegen runs. Do not edit; it is not committed.",
        "",
        "enum ShellRegistry {",
        "    /// One entry per folder under App/Features, sorted by folder name.",
        "    static let features: [any Feature] = [",
    ]
    lines += [f"        {t}()," for t in features(root)]
    lines += [
        "    ]",
        "",
        "    /// One entry per folder under App/Panels, in DetailPanelId order.",
        "    static let panels: [any DetailPanel] = [",
    ]
    lines += [f"        {t}()," for t in panels(root, order)]
    lines += [
        "    ]",
        "",
        "    /// Every DetailPanelId, in order (packages/contracts/schema/core/DetailPanelId.json).",
        "    static let panelOrder: [String] = [" + ", ".join(swift_string(i) for i in order) + "]",
        "",
        '    /// Host of the https link form (docs/decisions/owner.json, decision "domain").',
        f"    static let webHost = {swift_string(host)}",
        "}",
        "",
    ]
    return "\n".join(lines)


def check_bundle_id() -> None:
    want = decision("appId").get("iosBundleId")
    if not isinstance(want, str) or not want:
        raise Problem("docs/decisions/owner.json decision appId names no iOS bundle id")
    text = PROJECT.read_text(encoding="utf-8")
    found = re.findall(r"PRODUCT_BUNDLE_IDENTIFIER:\s*([A-Za-z0-9.\-]+)", text)
    # The app's id first; the test bundle's id extends it.
    if not found or found[0] != want or any(f != want and not f.startswith(want + ".") for f in found):
        raise Problem(f"project.yml bundle ids {found} do not match the owner's iOS bundle id {want}; update project.yml")


def write_if_changed(path: Path, data: bytes) -> bool:
    if path.is_file() and path.read_bytes() == data:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return True


def json_bytes(value) -> bytes:
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode("utf-8")


def sync_assets() -> list:
    changed = []
    info = {"info": {"author": "xcode", "version": 1}}
    if write_if_changed(ASSETS / "Contents.json", json_bytes(info)):
        changed.append("Assets.xcassets/Contents.json")
    icon = ASSETS / "AppIcon.appiconset"
    if write_if_changed(icon / "AppIcon.png", BRAND_ICON.read_bytes()):
        changed.append("AppIcon.png")
    icon_contents = {
        "images": [{"filename": "AppIcon.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"}],
        **info,
    }
    if write_if_changed(icon / "Contents.json", json_bytes(icon_contents)):
        changed.append("AppIcon.appiconset/Contents.json")
    mark = ASSETS / "BrandMark.imageset"
    if write_if_changed(mark / "mark.svg", BRAND_MARK_LIGHT.read_bytes()):
        changed.append("BrandMark.imageset/mark.svg")
    if write_if_changed(mark / "mark-night.svg", BRAND_MARK_DARK.read_bytes()):
        changed.append("BrandMark.imageset/mark-night.svg")
    mark_contents = {
        "images": [
            {"filename": "mark.svg", "idiom": "universal"},
            {
                "appearances": [{"appearance": "luminosity", "value": "dark"}],
                "filename": "mark-night.svg",
                "idiom": "universal",
            },
        ],
        "properties": {"preserves-vector-representation": True},
        **info,
    }
    if write_if_changed(mark / "Contents.json", json_bytes(mark_contents)):
        changed.append("BrandMark.imageset/Contents.json")
    return changed


def main(argv: list) -> int:
    mode = argv[1] if len(argv) > 1 else "generate"
    try:
        if mode == "print":
            sys.stdout.write(registry_text())
            return 0
        if mode == "check":
            want = registry_text()
            have = GENERATED.read_text(encoding="utf-8") if GENERATED.is_file() else ""
            if want != have:
                print("error: App/Features or App/Panels changed since xcodegen ran; run xcodegen generate in apps/ios")
                return 1
            return 0
        if mode == "generate":
            check_bundle_id()
            text = registry_text()
            wrote = write_if_changed(GENERATED, text.encode("utf-8"))
            changed = sync_assets()
            print(f"registry: {'written' if wrote else 'unchanged'}; assets: {', '.join(changed) if changed else 'unchanged'}")
            return 0
        print(f"usage: {Path(argv[0]).name} generate|check|print", file=sys.stderr)
        return 2
    except Problem as p:
        print(f"error: {p}")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
