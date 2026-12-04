#!/usr/bin/env python3
"""Run one check with bounded console output and a hashed receipt."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

core = Path(__file__).resolve().parent
root = core.parents[3]
name, *command = sys.argv[1:]
started = time.monotonic()
receipt_dir = core / "evidence"
receipt_dir.mkdir(exist_ok=True)
with tempfile.NamedTemporaryFile(prefix=f"SRV-01-{name}-", suffix=".log", delete=False) as log:
    result = subprocess.run(command, cwd=root, stdout=log, stderr=subprocess.STDOUT)
log_path = Path(log.name)
data = log_path.read_bytes()
sha = hashlib.sha256(data).hexdigest()
inputs = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
          for p in sorted(core.rglob("*")) if p.is_file() and "evidence" not in p.parts}
inputs["package-lock.json"] = hashlib.sha256((root / "package-lock.json").read_bytes()).hexdigest()
counts = {key: int(value) for key, value in re.findall(rb"^(?:#|\xe2\x84\xb9) (tests|pass|fail|skipped) (\d+)\r?$", data, re.M)}
counts = {key.decode(): value for key, value in counts.items()}
receipt = {"command": command, "exitCode": result.returncode, "counts": counts,
           "durationSeconds": round(time.monotonic() - started, 3), "log": str(log_path),
           "logSha256": sha, "inputs": inputs}
receipt_path = receipt_dir / f"{name}.json"
receipt_path.write_text(json.dumps(receipt, indent=2) + "\n")
receipt_sha = hashlib.sha256(receipt_path.read_bytes()).hexdigest()
match = hashlib.sha256(log_path.read_bytes()).hexdigest() == sha
print(f'{"PASS" if result.returncode == 0 and match else "FAIL"} {name} counts={json.dumps(counts, separators=(",", ":"))} '
      f'sha={receipt_sha} duration={receipt["durationSeconds"]}s receipt={receipt_path} log_hash={"match" if match else "mismatch"}')
sys.exit(result.returncode if match else 1)
