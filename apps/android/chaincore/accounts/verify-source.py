#!/usr/bin/env python3
"""Offline source/input checks only. Does not execute Kotlin or claim vector parity."""

import hashlib
import json
from pathlib import Path
import re


AREA = Path(__file__).resolve().parent
REPO = AREA.parents[3]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    checks = 0

    def check(condition, label):
        nonlocal checks
        if not condition:
            raise ValueError(label)
        checks += 1

    inputs = [Path(__file__).resolve()]
    for kind in ("main", "test"):
        root = AREA / f"src/{kind}/kotlin"
        files = sorted(root.rglob("*.kt"))
        check(bool(files), f"{kind} sources exist")
        for file in files:
            source = file.read_text()
            package = re.search(r"^package ([\w.]+)$", source, re.M)
            check(package is not None and package[1] == ".".join(file.relative_to(root).parent.parts),
                  f"package matches path: {file}")
            check(not re.search(r"^import (android|androidx)\.", source, re.M), f"JVM-only: {file}")
            check(not re.search(r"\b(Double|Float)\b", source), f"no floating point fields: {file}")
            inputs.append(file)

    build = REPO / "apps/android/chaincore/build.gradle.kts"
    workflow = REPO / ".github/workflows/chaincore.yml"
    loader = REPO / "apps/android/chaincore/testsupport/src/main/kotlin/opensquadron/chaincore/testsupport/VectorLoader.kt"
    inputs.extend((build, workflow, loader))
    check('"accounts"' in build.read_text(), "accounts area is registered")
    for kind in ("main", "test"):
        check(f'"$it/src/{kind}/kotlin"' in build.read_text(), f"{kind} source roots discovered")
    check("kotlin(\"plugin.serialization\")" in build.read_text(), "serialization plugin configured")
    check("chaincore check" in workflow.read_text(), "CI executes check and JUnit tests")
    check('resolve("packages/vectors/out")' in loader.read_text(), "loader uses frozen vectors")

    vector = REPO / "packages/vectors/out/squads/accounts.json"
    manifest = REPO / "packages/vectors/out/squads/manifest.json"
    inputs.extend((vector, manifest))
    corpus = json.loads(vector.read_text())
    entry = json.loads(manifest.read_text())["files"]["accounts.json"]
    check(digest(vector) == entry["sha256"], "frozen vector hash matches manifest")
    check(len(corpus["cases"]) == entry["cases"] == 30, "all 30 inputs are available")
    check(corpus["generatedBy"] == "@sqds/multisig@2.1.4", "SDK oracle is pinned")
    expected_types = {"Multisig", "Proposal", "VaultTransaction", "ConfigTransaction", "SpendingLimit",
                      "Batch", "VaultBatchTransaction", "TransactionBuffer", "ProgramConfig"}
    check({c["input"]["accountType"] for c in corpus["cases"]} == expected_types, "nine wire account types")
    for case in corpus["cases"]:
        account = case["input"]
        data = bytes.fromhex(account["dataHex"])
        discriminator = hashlib.sha256(f'account:{account["accountType"]}'.encode()).digest()[:8]
        check(data[:8] == discriminator, f'discriminator: {case["name"]}')
        check(account["owner"] == corpus["programId"], f'owner: {case["name"]}')
        check(isinstance(case["expected"], dict), f'expected fields: {case["name"]}')
    tests = (AREA / "src/test/kotlin/opensquadron/chaincore/accounts/AccountsVectorTest.kt").read_text()
    check('VectorLoader().load("squads/accounts.json")' in tests, "tests consume the original corpus")
    check(tests.count("@TestFactory") == 3, "three unfiltered corpus test factories")
    check(tests.count("@Test\n") == 6, "six additional boundary tests declared")

    # Validate the byte offsets used by the negative tests against the immutable input,
    # without implementing another decoder or treating this as Kotlin execution.
    by_name = {c["name"]: bytes.fromhex(c["input"]["dataHex"]) for c in corpus["cases"]}
    for name, offset, tag in (
        ("multisig_rent_none", 94, 0), ("proposal_active", 48, 1),
        ("config_AddMember_0", 85, 0), ("config_SetRentCollector_7", 86, 0),
        ("config_AddSpendingLimit_4", 159, 3), ("spending_limit_0", 113, 0),
    ):
        check(by_name[name][offset] == tag, f"negative-test tag offset: {name}")
    for name, offset, count in (
        ("multisig_rent_none", 96, 2), ("proposal_draft", 58, 0),
        ("vault_transaction_transfer_no_lookup", 83, 0),
        ("vault_transaction_transfer_no_lookup", 90, 3),
        ("vault_transaction_transfer_no_lookup", 190, 1),
        ("vault_transaction_transfer_no_lookup", 195, 2),
        ("vault_transaction_transfer_no_lookup", 201, 12),
        ("vault_transaction_transfer_no_lookup", 217, 0),
        ("config_AddMember_0", 81, 1), ("spending_limit_0", 131, 1), ("spending_limit_0", 167, 0),
    ):
        check(int.from_bytes(by_name[name][offset:offset + 4], "little") == count,
              f"negative-test vector offset: {name} at {offset}")

    hashes = {str(p.relative_to(REPO)): digest(p) for p in sorted(inputs)}
    report = dict(result="PASS", scope="source and frozen inputs only", checks=checks,
                  vectors_parsed=30, kotlin_tests_executed=0, compiled=False, input_sha256=hashes,
                  pending="Run chaincore check on the CI runner")
    evidence = AREA / "evidence/source-inputs.json"
    evidence.parent.mkdir(parents=True, exist_ok=True)
    evidence.write_text(json.dumps(report, indent=2) + "\n")
    check(all(digest(REPO / path) == sha for path, sha in hashes.items()), "input hashes unchanged")
    print(f"PASS source_checks={checks} vectors_parsed=30 kotlin_tests_executed=0 compiled=false "
          f"sha={digest(evidence)} receipt={evidence.relative_to(REPO)} hash=match")


if __name__ == "__main__":
    main()
