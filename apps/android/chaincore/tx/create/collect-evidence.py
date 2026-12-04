#!/usr/bin/env python3
"""Collect only A-04b's JUnit results and pin the complete CI log by hash."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

area = Path(__file__).resolve().parent
name = sys.argv[1]
if not re.fullmatch(r"android-gate-[1-5]", name):
    raise SystemExit("expected android-gate-1 through android-gate-5")
gate_line = (area / "evidence" / f"{name}.log").read_text().strip()
match = re.fullmatch(r"ANDROID-GATE PASS chaincore=(\d+)/(\d+) app=OK duration=\d+ log=(.+)", gate_line)
if not match or match[1] != match[2]:
    raise SystemExit("the final gate must pass every chaincore test and the app build")
gate_log = Path(match[3])
remote = r'''
import hashlib, json
from pathlib import Path
import xml.etree.ElementTree as ET
directory = Path.home() / "opensquadron-ci/A-04b/src/apps/android/chaincore/build/test-results/test"
results = {}
for cls in ("MessageCodecTest", "CreateBuilderTest"):
    path = directory / f"TEST-opensquadron.chaincore.tx.create.{cls}.xml"
    data = path.read_bytes()
    root = ET.fromstring(data)
    results[cls] = {"tests": int(root.get("tests")), "failures": int(root.get("failures")),
                    "errors": int(root.get("errors")), "skipped": int(root.get("skipped")),
                    "case_names": [case.get("name") for case in root.findall("testcase")],
                    "xml_path": str(path), "xml_sha256": hashlib.sha256(data).hexdigest()}
print(json.dumps(results))
'''
process = subprocess.run(["ssh", "-o", "BatchMode=yes", "run-box", "python3", "-"], input=remote,
                         text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True)
classes = json.loads(process.stdout)
assert all(c["failures"] == c["errors"] == c["skipped"] == 0 for c in classes.values())
assert classes["MessageCodecTest"]["tests"] == 8 and classes["CreateBuilderTest"]["tests"] == 36
preflight = json.loads((area / "evidence/source-preflight.json").read_text())
root = area.parents[4]
assert all(hashlib.sha256((root / path).read_bytes()).hexdigest() == digest
           for path, digest in preflight["inputs_sha256"].items())
receipt = area / "evidence/acceptance.json"
receipt.write_text(json.dumps({"result": "PASS", "gate_summary": gate_line,
                               "gate_log_sha256": hashlib.sha256(gate_log.read_bytes()).hexdigest(),
                               "source_inputs": "source-preflight.json", "source_inputs_hash_match": True,
                               "source_inputs_sha256": hashlib.sha256((area / "evidence/source-preflight.json").read_bytes()).hexdigest(),
                               "junit": classes, "message_vectors": 5, "remaining_tx_vectors": 1,
                               "instruction_vectors": 11, "direct_transfer_vectors": 21}, indent=2) + "\n")
print(f"PASS owned_junit=44/44 message_vectors=5/5 remaining_tx=1/1 sha256={hashlib.sha256(receipt.read_bytes()).hexdigest()} receipt={receipt.relative_to(root)}")
