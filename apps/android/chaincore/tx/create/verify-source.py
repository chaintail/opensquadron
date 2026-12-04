#!/usr/bin/env python3
"""Offline source/input preflight; this does not compile or execute Kotlin."""
import hashlib
import json
from pathlib import Path
import re
import time

AREA = Path(__file__).resolve().parent
ROOT = AREA.parents[4]


def main():
    started = time.monotonic()
    checks = []
    inventory = {}

    def check(ok, label):
        if not ok:
            raise AssertionError(label)
        checks.append(label)

    def record(path):
        inventory[str(path.relative_to(ROOT))] = hashlib.sha256(path.read_bytes()).hexdigest()

    build = ROOT / "apps/android/chaincore/build.gradle.kts"
    record(build)
    check('"tx/create"' in build.read_text(), "create source roots registered")
    sources = sorted(AREA.rglob("*.kt"))
    check(len(sources) == 6, "four production and two test Kotlin files")
    for path in sources:
        record(path)
        text = path.read_text()
        base = next(parent for parent in path.parents if parent.name == "kotlin")
        package = ".".join(path.relative_to(base).parent.parts)
        check(f"package {package}\n" in text, f"package path {path.name}")
        check(not re.search(r"^import (?:android|androidx)\.", text, re.M), f"JVM imports {path.name}")
        if "/main/" in str(path):
            check(not re.search(r"\b(?:Double|Float|HttpClient|Socket|ProcessBuilder)\b", text), f"local exact arithmetic {path.name}")
    for set_name, files in {"squads": ["message", "ix", "tx"], "decode-core": ["system", "token", "token-2022"]}.items():
        directory = ROOT / "packages/vectors/out" / set_name
        manifest = json.loads((directory / "manifest.json").read_text())
        record(directory / "manifest.json")
        for name in files:
            path = directory / f"{name}.json"
            record(path)
            data = json.loads(path.read_text())
            check(inventory[str(path.relative_to(ROOT))] == manifest["files"][path.name]["sha256"], f"oracle hash {set_name}/{name}")
            check(len(data["cases"]) == manifest["files"][path.name]["cases"], f"oracle count {set_name}/{name}")
            if name == "message":
                check(len(data["cases"]) == 5, "five message vectors")
                for case in data["cases"]:
                    compact = bytes.fromhex(case["expected"]["compactHex"])
                    stored = bytes.fromhex(case["expected"]["storedBorshHex"])
                    check(compact[:3] == stored[:3], f"message headers {case['name']}")
            if name == "tx":
                remaining = [c for c in data["cases"] if c["name"] == "create_v0_with_create_key"]
                check(len(remaining) == 1, "remaining transaction vector present")
                expected = remaining[0]["expected"]
                wire = bytes.fromhex(expected["wireHex"])
                check(len(wire) == expected["byteLength"] <= 1232, "remaining transaction packet size")
            if set_name == "decode-core":
                supported = [c for c in data["cases"] if c["input"]["builder"] == "SystemProgram.transfer" or
                             c["input"]["builder"] == "createTransferCheckedInstruction" and
                             "multiSigners" not in c["input"]["params"]]
                check(len(supported) == (5 if name == "system" else 8), f"direct authority fixtures {name}")
    # Pin the actual API sources and frozen model inputs used by these builders.
    for area in ("accounts", "model", "rpc", "tx/wire", "tx/vote", "tx/execute"):
        for path in sorted((ROOT / "apps/android/chaincore" / area / "src/main/kotlin").rglob("*.kt")):
            record(path)
    generated = (ROOT / "apps/android/chaincore/model/src/main/kotlin/opensquadron/chaincore/model/GeneratedModels.kt").read_text()
    builder = (AREA / "src/main/kotlin/opensquadron/chaincore/tx/create/CreateBuilder.kt").read_text()
    tests = (AREA / "src/test/kotlin/opensquadron/chaincore/tx/create/CreateBuilderTest.kt").read_text()
    check('value class Address(val value: String)' in generated and 'val `key`: Address' in generated,
          "generated member Address is a value type")
    check('Base58.publicKey(member.key.value)' in builder and 'MemberPermissions(Address(' in tests,
          "member key boundary uses generated Address value")
    for path in (ROOT / "ops/run-box/android-gate.sh", ROOT / "ops/run-box/android-gate-remote.sh", Path(__file__).resolve()):
        record(path)
    check(all(hashlib.sha256((ROOT / p).read_bytes()).hexdigest() == sha for p, sha in inventory.items()), "input hashes match")
    evidence = AREA / "evidence"
    evidence.mkdir(exist_ok=True)
    receipt = evidence / "source-preflight.json"
    receipt.write_text(json.dumps({"result": "PASS", "checks": checks, "inputs_sha256": inventory,
                                   "message_vectors": 5, "remaining_tx_vectors": 1, "kotlin_tests_run": 0}, indent=2) + "\n")
    sha = hashlib.sha256(receipt.read_bytes()).hexdigest()
    print(f"PASS checks={len(checks)} message_vectors=5 remaining_tx=1 kotlin_tests_run=0 sha256={sha} duration={time.monotonic()-started:.3f}s receipt={receipt.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
