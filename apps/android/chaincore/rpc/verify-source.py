#!/usr/bin/env python3
"""Offline A-02 source/input inspection. Does not execute or compile Kotlin."""
import hashlib
import json
from pathlib import Path
import re

AREA = Path(__file__).resolve().parent
REPO = AREA.parents[3]
checks = []
inputs = {}


def check(condition, label):
    if not condition:
        raise ValueError(label)
    checks.append(label)


def record(path):
    inputs[str(path.relative_to(REPO))] = hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    build = REPO / "apps/android/chaincore/build.gradle.kts"
    record(build)
    text = build.read_text()
    check('"rpc"' in text and '"$it/src/main/kotlin"' in text and
          '"$it/src/test/kotlin"' in text, "shared build registers rpc source roots")
    check('api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")' in text,
          "JSON runtime is already declared by the build owner")
    check('jvmToolchain(17)' in text and 'useJUnitPlatform()' in text,
          "JDK and test platform are declared")
    for name in ("rpc.ts", "base.ts"):
        record(REPO / "packages/contracts/src/core" / name)
    for name in ("README.md", "NEXT-SESSION.md"):
        record(AREA / name)

    kotlin_files = sorted(AREA.glob("src/*/kotlin/**/*.kt"))
    check(len(kotlin_files) == 8, "six production files and two test files exist")
    tests = []
    factories = 0
    for path in kotlin_files:
        record(path)
        source = path.read_text()
        source_root = next(parent for parent in path.parents if parent.name == "kotlin")
        package = ".".join(path.relative_to(source_root).parent.parts)
        check(re.search(rf"^package {re.escape(package)}$", source, re.M) is not None,
              f"package matches path: {path.name}")
        check(re.search(r"^import (android|androidx)\.", source, re.M) is None,
              f"JVM-only imports: {path.name}")
        check(re.search(r"\b(Double|Float)\b|\.to(Double|Float)\(", source) is None,
              f"no floating point amount conversion: {path.name}")
        if "/src/main/" in str(path):
            check(re.search(r"\b(class|interface|typealias)\s+(AccountInfo|VerifiedRead|Blockhash|SimulationResult|SignatureStatus|LookupTable)\b", source) is None,
                  f"no duplicated contract models: {path.name}")
        else:
            tests.extend(re.findall(r"@Test\s+fun\s+(\w+)", source))
            factories += len(re.findall(r"@TestFactory", source))
    check(len(tests) >= 20 and factories == 1, "JUnit cases and one dynamic vector factory are present")
    rpc_test = AREA / "src/test/kotlin/opensquadron/chaincore/rpc/RpcTest.kt"
    check("okhttp3.mockwebserver.MockWebServer" in rpc_test.read_text(),
          "HTTP tests use MockWebServer")

    init = AREA / "ci.init.gradle.kts"
    record(init)
    check('"testImplementation", "com.squareup.okhttp3:mockwebserver:4.12.0"' in init.read_text(),
          "CI init script supplies the test dependency within ownership")
    loader = REPO / "apps/android/chaincore/testsupport/src/main/kotlin/opensquadron/chaincore/testsupport/VectorLoader.kt"
    record(loader)
    check('resolve("packages/vectors/out")' in loader.read_text(), "shared loader resolves the repository oracle path")
    pda_test = AREA / "src/test/kotlin/opensquadron/chaincore/rpc/PdaTest.kt"
    check('cases("squads/pda.json")' in pda_test.read_text(), "PDA tests select the committed oracle")
    manifest_file = REPO / "packages/vectors/out/squads/manifest.json"
    vector_file = REPO / "packages/vectors/out/squads/pda.json"
    record(manifest_file)
    record(vector_file)
    manifest = json.loads(manifest_file.read_text())
    vectors = json.loads(vector_file.read_text())
    cases = vectors["cases"]
    oracle = manifest["files"]["pda.json"]
    check(inputs[str(vector_file.relative_to(REPO))] == oracle["sha256"], "PDA oracle hash matches its manifest")
    check(vectors["format"] == "vectors-v1" and len(cases) == oracle["cases"], "PDA oracle format and case count match")
    check(len({case["name"] for case in cases}) == len(cases), "PDA oracle case names are unique")
    for case in cases:
        seeds = [bytes.fromhex(seed) for seed in case["input"]["seedsHex"]]
        check(len(seeds) <= 15 and all(len(seed) <= 32 for seed in seeds), f"valid seed bounds: {case['name']}")
        check(0 <= case["expected"]["bump"] <= 255, f"valid expected bump: {case['name']}")
    record(Path(__file__).resolve())
    check(all(hashlib.sha256((REPO / name).read_bytes()).hexdigest() == digest
              for name, digest in inputs.items()), "all recorded input hashes still match")
    report = {
        "instrument": "offline source/input inspection; no Kotlin execution",
        "checks": len(checks), "passed": len(checks),
        "planned_junit_tests": tests, "planned_dynamic_pda_cases": len(cases),
        "sha256": dict(sorted(inputs.items())),
        "not_run": ["Kotlin compiler", "Gradle", "JVM tests", "MockWebServer", "live RPC"],
        "acceptance": "UNVERIFIED: JVM tests and pda.json require CI",
    }
    output = AREA / "evidence/source-inputs.json"
    output.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    print(f"# tests {len(checks)}\n# pass {len(checks)}\n# fail 0")
    print(f"planned_junit_tests={len(tests)} planned_dynamic_pda_cases={len(cases)}")
    print(f"inventory={output.relative_to(REPO)} sha256={hashlib.sha256(output.read_bytes()).hexdigest()} hash=match")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError) as error:
        print(f"ERROR: {error}\n# fail 1")
        raise SystemExit(1)
