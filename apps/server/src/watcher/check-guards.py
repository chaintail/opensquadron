#!/usr/bin/env python3
"""Compare pinned guard failures with main; never waive a new failure."""
import json
from pathlib import Path
import sys

evidence = Path(__file__).resolve().parent / "evidence"
def failures(name):
    receipt = json.loads((evidence / f"{name}.json").read_text())
    lines = Path(receipt["log"]).read_text().splitlines()
    return receipt["exitCode"], sorted(line for line in lines if not line.startswith(("PASS ", "FAIL ")))

current_code, current = failures("guards")
base_code, base = failures("guards-control")
match = current == base and current_code == base_code and current_code in (0, 1)
print(f'{"PASS" if match else "FAIL"} guard-baseline baseline_errors={len(base)} current_errors={len(current)} introduced={len(set(current)-set(base))}')
sys.exit(0 if match else 1)
