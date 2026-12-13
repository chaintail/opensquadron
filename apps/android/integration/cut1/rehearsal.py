"""Check selected Android journeys against sources locally or named Android JUnit reports."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
ANDROID = HERE.parents[1]
TESTS = ANDROID / "app/src/test/kotlin/com/opensquadron/app"
PACKAGE = "com.opensquadron.app."
SUITE = r"(?:[a-z]\w*\.)+[A-Z]\w*Test"
METHOD = r"[a-zA-Z]\w+"


def required(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def selected(manifests):
    tests = {}
    for manifest in manifests:
        cases = json.loads(manifest.read_text())
        required(isinstance(cases, dict) and cases, f"Empty manifest {manifest}")
        for name, methods in cases.items():
            required(re.fullmatch(SUITE, name), "Invalid test class")
            required(isinstance(methods, list) and methods, f"Missing methods for {name}")
            group = tests.setdefault(name, set())
            for method in methods:
                required(re.fullmatch(METHOD, method) and method not in group, f"Unexpected case {name}.{method}")
                group.add(method)
    return tests


def junit(data, suite, methods):
    root = ET.fromstring(data)
    required(root.tag == "testsuite" and root.get("name") == suite, f"Wrong suite for {suite}")
    rows = root.findall("testcase")
    required(len(rows) == int(root.get("tests", "0")), f"Incomplete report for {suite}")
    for key in ("errors", "failures", "skipped"):
        required(root.get(key, "0") == "0", f"{key} in {suite}")
    for method in methods:
        matches = [case for case in rows if case.get("classname") == suite and
                   re.fullmatch(re.escape(method) + r"(?:\[\d+\])?", case.get("name", ""))]
        required(len(matches) == 1 and len(matches[0]) == 0, f"Missing or unsuccessful case {suite}.{method}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, nargs="*", default=[HERE / "cases.json"])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--files", action="store_true", help="Only list the selected relative XML filenames")
    mode.add_argument("--reports", type=Path, help="Verify this single run's testDebugUnitTest XML files")
    mode.add_argument("--overlay", type=Path, help="Source preflight only, staged tree relative to com/opensquadron/app")
    parser.add_argument("--output", type=Path, help="New JSON path outside the worktree for counts and hashes")
    args = parser.parse_args()
    tests = selected(args.manifest)
    if args.files:
        for name in sorted(tests):
            print(f"TEST-{PACKAGE}{name}.xml")
        return
    report = {"instrument": "junit" if args.reports else "source-only", "suites": {}}
    for name, methods in sorted(tests.items()):
        relative = Path(*name.split(".")).with_suffix(".kt")
        path = TESTS / relative
        if args.overlay and (args.overlay / relative).is_file():
            path = args.overlay / relative
        data = path.read_bytes()
        source = data.decode()
        required(f"package {PACKAGE}{name.rsplit('.', 1)[0]}" in source and
                 re.search(r"\bclass\s+" + name.split(".")[-1] + r"\b", source), f"Missing class {name}")
        for method in methods:
            required(re.search(r"@Test\s+(?:@[^\n]+\s+)*fun\s+" + method + r"\s*\(", source),
                     f"Missing @Test {name}.{method}")
        suite = PACKAGE + name
        evidence = {"sourceSha256": digest(data), "tests": sorted(methods)}
        if args.reports:
            xml = (args.reports / f"TEST-{suite}.xml").read_bytes()
            junit(xml, suite, methods)
            evidence["junitSha256"] = digest(xml)
        report["suites"][suite] = evidence
    report["count"] = sum(map(len, tests.values()))
    if args.output:
        with args.output.open("x") as out:
            json.dump(report, out, indent=2, sort_keys=True)
            out.write("\n")
    for name, methods in sorted(tests.items()):
        for method in sorted(methods):
            print("ok", report["instrument"], name + "." + method)


if __name__ == "__main__":
    main()
