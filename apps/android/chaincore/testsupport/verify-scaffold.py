#!/usr/bin/env python3
"""Offline source/input preflight; never launches Gradle or a Kotlin compiler."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


REPO = Path(__file__).resolve().parents[4]
CHAINCORE = REPO / "apps/android/chaincore"
AREAS = {
    "rpc", "accounts", "model", "tx/vote", "tx/execute", "tx/wire", "tx/create",
    "decode/core", "decode/extra", "decode/percolator", "decode/phoenix", "verify",
}


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def json_document(path):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate JSON key {key} in {path}")
            result[key] = value
        return result

    def reject_constant(value):
        raise ValueError(f"Non-finite JSON number {value} in {path}")

    return json.loads(path.read_text(), object_pairs_hook=unique_object,
                      parse_constant=reject_constant)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path,
                        default=CHAINCORE / "build/receipts/source-inputs.json")
    args = parser.parse_args()
    checks = []

    def check(condition, label):
        if not condition:
            raise ValueError(label)
        checks.append(label)

    build = (CHAINCORE / "build.gradle.kts").read_text()
    area_block = re.search(r"val areas = listOf\((.*?)\n\)", build, re.S)
    check(area_block is not None, "area source roots are declared")
    areas = re.findall(r'"([^"]+)"', area_block.group(1))
    check(len(areas) == len(AREAS) and set(areas) == AREAS, "all 12 area source roots are registered")
    check('"$it/src/main/kotlin"' in build and '"$it/src/test/kotlin"' in build,
          "each area has separate production and test source roots")
    production_block = build.split("sourceSets {", 1)[1].split("test {", 1)[0]
    check("testsupport" not in production_block, "test support is outside production Kotlin sources")

    support = CHAINCORE / "testsupport"
    source_files = [CHAINCORE / "build.gradle.kts", CHAINCORE / "settings.gradle.kts",
                    REPO / ".github/workflows/chaincore.yml", Path(__file__).resolve()]
    for kind in ("main", "test"):
        source_root = support / f"src/{kind}/kotlin"
        for path in sorted(source_root.rglob("*.kt")):
            text = path.read_text()
            package = re.search(r"^package ([\w.]+)$", text, re.M)
            expected = ".".join(path.relative_to(source_root).parent.parts)
            check(package is not None and package.group(1) == expected,
                  f"package matches source path: {path.relative_to(REPO)}")
            check(not re.search(r"^import (android|androidx)\.", text, re.M),
                  f"JVM-only imports: {path.name}")
            source_files.append(path)

    test_root = support / "src/test/kotlin/opensquadron/chaincore"
    area_tests = {
        "rpc": "rpc/RpcScaffoldTest.kt", "accounts": "accounts/AccountsScaffoldTest.kt",
        "model": "model/ModelScaffoldTest.kt", "tx/vote": "tx/TxScaffoldTest.kt",
        "tx/execute": "tx/TxScaffoldTest.kt", "tx/wire": "tx/TxScaffoldTest.kt",
        "tx/create": "tx/TxScaffoldTest.kt", "decode/core": "decode/DecodeScaffoldTest.kt",
        "decode/extra": "decode/DecodeScaffoldTest.kt",
        "decode/percolator": "decode/DecodeScaffoldTest.kt",
        "decode/phoenix": "decode/DecodeScaffoldTest.kt", "verify": "verify/VerifyScaffoldTest.kt",
    }
    for area, relative in area_tests.items():
        name = area.split("/")[-1]
        check(re.search(rf"@Test\s+fun {name}\(\)", (test_root / relative).read_text()) is not None,
              f"JUnit scaffold test exists: {area}")

    vector_root = REPO / "packages/vectors/out"
    vectors = {}
    manifests = {}
    case_count = 0
    for name in ("squads", "decode-core", "decode-jupiter"):
        manifest_path = vector_root / name / "manifest.json"
        manifest = json_document(manifest_path)
        manifests[str(manifest_path.relative_to(REPO))] = sha256(manifest_path)
        check(bool(manifest["files"]), f"nonempty oracle manifest: {name}")
        for filename, expected in manifest["files"].items():
            path = (vector_root / name / filename).resolve(strict=True)
            check(path.is_relative_to(vector_root.resolve()), f"vector path stays in oracle root: {name}/{filename}")
            document = json_document(path)
            digest = sha256(path)
            check(digest == expected["sha256"], f"oracle hash matches: {name}/{filename}")
            check(document["format"] == manifest["format"] and
                  document["format"] in ("vectors-v1", "vectors-decode-v1"),
                  f"supported vector format: {name}/{filename}")
            cases = document["cases"]
            check(isinstance(cases, list) and len(cases) == expected["cases"] and
                  len(cases) > 0 and all(isinstance(case, dict) for case in cases),
                  f"oracle case count matches: {name}/{filename}")
            case_count += len(cases)
            vectors[str(path.relative_to(REPO))] = {"sha256": digest, "cases": len(cases)}

    pda = json_document(vector_root / "squads/pda.json")["cases"][0]
    check(pda["name"] == "program_config" and
          pda["expected"]["address"] == "BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr" and
          pda["expected"]["bump"] == 255, "SDK vector referenced by the loader test exists")

    fixtures = {}
    fixture_root = REPO / "packages/contracts/fixtures/core"
    index = json_document(fixture_root / "index.json")
    for name in ["index.json", *index]:
        path = (fixture_root / name).resolve(strict=True)
        check(path.is_relative_to(fixture_root.resolve()), f"core fixture path stays in contracts: {name}")
        json_document(path)
        fixtures[str(path.relative_to(REPO))] = sha256(path)
        check(True, f"core fixture parses: {name}")

    report = {
        "instrument": "offline source and input preflight",
        "checks": len(checks), "areas": len(areas), "vector_files": len(vectors),
        "vector_cases": case_count, "fixture_files": len(fixtures),
        "source_sha256": {str(p.relative_to(REPO)): sha256(p) for p in sorted(source_files)},
        "manifest_sha256": manifests, "vectors": vectors, "fixture_sha256": fixtures,
        "not_executed": ["Gradle", "Kotlin compilation", "JVM tests", "GitHub Actions"],
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    print(f"# tests {len(checks)}")
    print(f"# pass {len(checks)}")
    print("# fail 0")
    print(f"areas={len(areas)} vector_files={len(vectors)} vector_cases={case_count} fixture_files={len(fixtures)}")
    print(f"inventory={args.report} sha256={sha256(args.report)}")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        print("# fail 1")
        sys.exit(1)
