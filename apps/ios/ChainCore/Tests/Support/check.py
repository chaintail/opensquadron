#!/usr/bin/env python3
"""Offline source preflight and a quiet macOS Swift test runner. No downloads."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback

SUPPORT = Path(__file__).resolve().parent
PACKAGE = SUPPORT.parents[1]
REPOSITORY = PACKAGE.parents[2]
AREAS = ("Rpc", "Accounts", "Tx", "Core", "Decode", "Model")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def preflight(log, counts):
    manifest = PACKAGE / "Package.swift"
    text = manifest.read_text()
    assert text.startswith("// swift-tools-version: 5.9\n")
    for name in AREAS:
        assert '"' + name + '"' in text, name
        test = SUPPORT / "Tests" / "Areas" / (name + "ScaffoldTests.swift")
        assert "final class " + name + "ScaffoldTests: XCTestCase" in test.read_text()
        assert "func testAreaHarness() {}" in test.read_text()
    for path in (SUPPORT / "Helpers/VectorLoader.swift", SUPPORT / "Scaffold/ChainCore.swift",
                 SUPPORT / "Tests/VectorLoaderTests.swift"):
        assert path.is_file(), path
    assert 'products: [.library(name: "ChainCore", targets: ["ChainCore"])]' in text
    assert "dependencies: []" in text
    assert 'path: "Sources"' in text and 'Sources/\\(area)/Tests' in text
    loader = (SUPPORT / "Helpers/VectorLoader.swift").read_text()
    assert '"packages/vectors/out"' in loader and "OPENSQUADRON_REPO_ROOT" in loader

    vectors = REPOSITORY / "packages/vectors/out"
    files = sorted(vectors.rglob("*.json"))
    assert files, "No vector files"
    counts["vector_files"] = len(files)
    counts["vector_sets"] = 0
    counts["vector_cases"] = 0
    for path in files:
        data = json.loads(path.read_text())
        assert data["format"] in ("vectors-v1", "vectors-decode-v1", "vectors-decode-sequence-v1"), path
        if path.name != "manifest.json":
            assert isinstance(data["cases"], list) and data["cases"], path
            assert all(isinstance(c, dict) and isinstance(c["name"], str) for c in data["cases"]), path
            counts["vector_sets"] += 1
            counts["vector_cases"] += len(data["cases"])
    pda = json.loads((vectors / "squads/pda.json").read_text())
    config = next(c for c in pda["cases"] if c["name"] == "program_config")
    assert config["expected"] == {"address": "BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr", "bump": 255}
    fixtures = sorted((REPOSITORY / "packages/contracts/fixtures/core").glob("*.json"))
    assert fixtures, "No core fixtures"
    for path in fixtures:
        json.loads(path.read_text())
    counts["core_fixture_files"] = len(fixtures)
    counts["scaffold_areas"] = len(AREAS)
    script = REPOSITORY / "apps/ios/ci/test.sh"
    assert os.access(script, os.X_OK), "test.sh must be executable"
    subprocess.run(["bash", "-n", str(script)], check=True, stdout=log, stderr=log)
    counts["shell_syntax_checks"] = 1
    if shutil.which("shellcheck"):
        subprocess.run(["shellcheck", str(script)], check=True, stdout=log, stderr=log)
        counts["shellcheck"] = 1
    log.write(b"Source layout, loader paths, committed JSON and shell checks passed. Swift was not invoked.\n")


def swift_test(log, counts, arguments, output):
    if platform.system() != "Darwin":
        raise RuntimeError("Run Swift acceptance on the Mac build machine; this host may run only preflight.")
    swift = shutil.which("swift")
    if swift is None:
        raise RuntimeError("Swift is required on the Mac build machine.")
    env = dict(os.environ, OPENSQUADRON_REPO_ROOT=str(REPOSITORY))
    subprocess.run([swift, "--version"], check=True, stdout=log, stderr=log, env=env)
    # Reports and build products stay outside the source tree by default.
    # No package dependencies exist, so resolution never needs the network.
    command = [swift, "test", "--package-path", str(PACKAGE), "--scratch-path",
               str(output / "build"), "--disable-automatic-resolution"] + arguments
    result = subprocess.run(command, stdout=log, stderr=log, env=env)
    log.flush()
    report = Path(log.name).read_text(errors="replace")
    totals = re.findall(r"Executed (\d+) tests?, with (\d+) failures?", report)
    if totals:
        counts["tests"], counts["failures"] = map(int, totals[-1])
    if result.returncode:
        raise RuntimeError("swift test exited " + str(result.returncode))
    if not totals or counts["tests"] == 0 or counts["failures"]:
        raise RuntimeError("No successful XCTest execution summary was found.")


def main():
    started = time.monotonic()
    mode = sys.argv[1] if len(sys.argv) > 1 else "preflight"
    output = Path(os.environ.get("CHAINCORE_TEST_OUTPUT") or tempfile.mkdtemp(prefix="chaincore-"))
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    log_path = output / (mode + ".log")
    receipt_path = output / (mode + ".json")
    counts = {"jobs": 1}
    status = "PASS"
    with log_path.open("wb") as log:
        try:
            if mode == "preflight":
                assert len(sys.argv) <= 2, "preflight takes no arguments"
                preflight(log, counts)
            elif mode == "swift":
                swift_test(log, counts, sys.argv[2:], output)
            else:
                raise ValueError("Expected preflight or swift")
        except Exception:
            status = "FAIL"
            log.write(traceback.format_exc().encode())
    inputs = [PACKAGE / "Package.swift", REPOSITORY / "apps/ios/ci/test.sh"]
    inputs += [p for p in SUPPORT.rglob("*") if p.suffix in (".swift", ".py", ".md") and "evidence" not in p.parts]
    inputs += list((REPOSITORY / "packages/vectors/out").rglob("*.json"))
    inputs += list((REPOSITORY / "packages/contracts/fixtures/core").glob("*.json"))
    # Include later area implementations and their tests in the runtime receipt.
    inputs += list((PACKAGE / "Sources").rglob("*.swift"))
    hashes = {str(p.relative_to(REPOSITORY)): sha(p) for p in sorted(set(inputs))}
    log_sha = sha(log_path)
    duration = round(time.monotonic() - started, 3)
    receipt = dict(status=status, instrument=mode, command=sys.argv, counts=counts,
                   duration_seconds=duration, log=str(log_path), sha256=log_sha,
                   source_inputs=hashes, compiled=(mode == "swift" and status == "PASS"))
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n")
    match = sha(log_path) == log_sha and all(sha(REPOSITORY / p) == digest for p, digest in hashes.items())
    if not match:
        status = "FAIL"
    print(f"{status} counts={json.dumps(counts, separators=(',', ':'))} sha={log_sha} "
          f"duration={duration}s receipt={receipt_path} receipt_sha={sha(receipt_path)} "
          f"hash={'match' if match else 'mismatch'}")
    return 0 if status == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
