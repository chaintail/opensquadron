#!/usr/bin/env python3
"""A-04 source/input preflight only. Does not compile or execute Kotlin."""
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[5]
CHAIN = ROOT / "apps/android/chaincore"
OWNED = [CHAIN / "tx" / area for area in ("vote", "execute", "wire")]
checks = []


def check(condition, label):
    if not condition:
        raise AssertionError(label)
    checks.append(label)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    build = (CHAIN / "build.gradle.kts").read_text()
    for area in ("vote", "execute", "wire"):
        check(f'"tx/{area}"' in build, f"registered source root tx/{area}")
    check('"$it/src/main/kotlin"' in build and '"$it/src/test/kotlin"' in build, "production and test discovery")
    check("jvmToolchain(17)" in build and 'useJUnitPlatform()' in build, "JVM 17 and JUnit platform")
    sources = sorted(path for area in OWNED for path in area.rglob("*.kt"))
    check(len(sources) == 11, "all seven production and four test Kotlin files present")
    inventory = {}
    for path in sources:
        text = path.read_text()
        base = next(parent for parent in path.parents if parent.name == "kotlin")
        expected_package = ".".join(path.relative_to(base).parent.parts)
        check(f"package {expected_package}\n" in text, f"package path: {path.name}")
        check(not re.search(r"^import (?:android|androidx)\.", text, re.M), f"JVM-only imports: {path.name}")
        if "/main/" in path.as_posix():
            check(not re.search(r"^import (?:kotlinx\.serialization|opensquadron\.chaincore\.(?:model|testsupport)|org\.junit)\.", text, re.M),
                  f"no test or unavailable generated-model dependencies: {path.name}")
            check(not re.search(r"\b(?:Double|Float|HttpClient|URL|Socket|ProcessBuilder)\b", text), f"no floating point or network/process APIs: {path.name}")
        inventory[str(path.relative_to(ROOT))] = sha(path)

    vector_root = ROOT / "packages/vectors/out/squads"
    manifest = json.loads((vector_root / "manifest.json").read_text())
    vectors = {}
    for name in ("ix", "tx", "pda"):
        path = vector_root / f"{name}.json"
        data = json.loads(path.read_text())
        check(data["format"] == "vectors-v1", f"format: {name}")
        check(data["generatedBy"] == "@sqds/multisig@2.1.4", f"oracle version: {name}")
        check(sha(path) == manifest["files"][path.name]["sha256"], f"manifest hash match: {name}")
        check(len(data["cases"]) == manifest["files"][path.name]["cases"], f"manifest count match: {name}")
        check(len({case["name"] for case in data["cases"]}) == len(data["cases"]), f"unique case names: {name}")
        inventory[str(path.relative_to(ROOT))] = sha(path)
        vectors[name] = data["cases"]
    inventory[str((vector_root / "manifest.json").relative_to(ROOT))] = sha(vector_root / "manifest.json")
    ix = [case for case in vectors["ix"] if case["name"].startswith(("proposal_approve", "proposal_reject", "proposal_cancel_v2", "vault_transaction_execute_"))
          or case["name"] in ("compute_unit_limit", "request_heap_frame")]
    tx = [case for case in vectors["tx"] if case["name"] == "approve_legacy" or case["name"].startswith("execute_v0_")]
    check(len(ix) == 15 and len(tx) == 5, "15 matching ix and 5 matching tx inputs")
    check({case["name"] for case in tx} == {"approve_legacy", "execute_v0_0_tables", "execute_v0_1_tables", "execute_v0_2_tables", "execute_v0_0_tables_ephemeral"}, "required transaction cases")
    for case in ix:
        expected = case["expected"]
        check(bytes.fromhex(expected["dataHex"])[:8] == bytes(expected["discriminator"]), f"instruction discriminator: {case['name']}")
    for case in tx:
        expected = case["expected"]
        wire, message = bytes.fromhex(expected["wireHex"]), bytes.fromhex(expected["messageHex"])
        signatures = len(expected["requiredSigners"])
        check(signatures < 128 and wire == bytes([signatures]) + bytes(64 * signatures) + message, f"signature framing: {case['name']}")
        check(len(wire) == expected["byteLength"] <= 1232, f"packet size: {case['name']}")
        if case["name"].startswith("execute"):
            check(message[0] == 128 and len(bytes.fromhex(case["input"]["vaultTransactionDataHex"])) > 94, f"v0 and stored input: {case['name']}")

    loader = (CHAIN / "testsupport/src/main/kotlin/opensquadron/chaincore/testsupport/VectorLoader.kt").read_text()
    assertions = (CHAIN / "tx/wire/src/test/kotlin/opensquadron/chaincore/tx/wire/VectorAssertions.kt").read_text()
    check('resolve("packages/vectors/out")' in loader and 'cases("squads/$file.json")' in assertions, "loader resolves committed vector paths")
    for field in ("messageHex", "wireHex", "byteLength", "requiredSigners", "signatures"):
        check(f'"{field}"' in assertions, f"JVM tests assert {field}")
    vote = (CHAIN / "tx/vote/src/main/kotlin/opensquadron/chaincore/tx/vote/VoteBuilder.kt").read_text()
    for method, oracle in (("approve", "proposal_approve"), ("reject", "proposal_reject"), ("cancel", "proposal_cancel_v2")):
        block = vote.split(f"fun {method}(", 1)[1].split("\n\n", 1)[0]
        values = re.search(r"byteArrayOf\((.*)\), (?:false|true)", block).group(1)
        discriminator = bytes(int(value.strip().replace(".toByte()", "")) for value in values.split(","))
        expected = next(case["expected"] for case in ix if case["name"] == oracle)
        check(discriminator == bytes(expected["discriminator"]), f"source discriminator matches oracle: {method}")
    tests = "\n".join(path.read_text() for path in sources if "/test/" in path.as_posix())
    for name in ("instructions", "legacyApproval", "instructionVectors", "transactionVectors", "transactionWire", "pdaVectors", "computeBudgetVectors"):
        check(bool(re.search(rf"@Test(?:Factory)?\s+fun {name}\(", tests)), f"JUnit discovery: {name}")
    # Hash every input this preflight depends on. Compare inventory without printing file contents.
    for path in (CHAIN / "build.gradle.kts", CHAIN / "testsupport/src/main/kotlin/opensquadron/chaincore/testsupport/VectorLoader.kt", Path(__file__).resolve()):
        inventory[str(path.relative_to(ROOT))] = sha(path)
    check(all(sha(ROOT / path) == digest for path, digest in inventory.items()), "input inventory hash match")
    evidence = CHAIN / "tx/wire/evidence"
    evidence.mkdir(exist_ok=True)
    (evidence / "source-inputs.json").write_text(json.dumps({
        "scope": "source/input checks only; Kotlin compilation and JVM vector execution pending CI",
        "checks": checks,
        "matching_ix_cases": [case["name"] for case in ix],
        "matching_tx_cases": [case["name"] for case in tx],
        "inputs_sha256": inventory,
    }, indent=2) + "\n")
    print(f"PASS source/input checks={len(checks)} matching_ix=15 matching_tx=5 kotlin_tests_run=0 inventory=match")


if __name__ == "__main__":
    main()
