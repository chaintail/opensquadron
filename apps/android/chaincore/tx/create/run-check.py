#!/usr/bin/env python3
"""Run a check with bounded console output and a hashed log/receipt."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time

area = Path(__file__).resolve().parent
root = area.parents[4]
name, *command = sys.argv[1:]
if not name.replace("-", "").isalnum() or not command:
    raise SystemExit("usage: run-check.py NAME COMMAND [ARG ...]")
evidence = area / "evidence"
evidence.mkdir(exist_ok=True)
log = evidence / f"{name}.log"
started = time.monotonic()
with log.open("w") as output:
    result = subprocess.run(command, cwd=root, stdout=output, stderr=subprocess.STDOUT)
receipt = evidence / f"{name}.json"
digest = hashlib.sha256(log.read_bytes()).hexdigest()
receipt.write_text(json.dumps({"result": "PASS" if result.returncode == 0 else "FAIL", "command": command,
                               "exit_code": result.returncode, "duration_seconds": round(time.monotonic() - started, 3),
                               "log": str(log.relative_to(root)), "log_sha256": digest}, indent=2) + "\n")
match = hashlib.sha256(log.read_bytes()).hexdigest() == digest
print(f"{'PASS' if result.returncode == 0 and match else 'FAIL'} check={name} exit={result.returncode} sha256={digest} hash={'match' if match else 'mismatch'} duration={time.monotonic()-started:.3f}s receipt={receipt.relative_to(root)}")
raise SystemExit(result.returncode if match else 1)
