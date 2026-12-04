#!/usr/bin/env python3
"""One summary line per job; full output stays outside the repository."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

area = Path(__file__).resolve().parent
root = area.parents[3]
name, *command = sys.argv[1:]
started = time.monotonic()
with tempfile.NamedTemporaryFile(prefix=f"SRV-05-{name}-", suffix=".log", delete=False) as log:
    result = subprocess.run(command, cwd=root, stdout=log, stderr=subprocess.STDOUT)
log_path = Path(log.name)
data = log_path.read_bytes()
counts = {key.decode(): int(value) for key, value in re.findall(rb"^(?:#|\xe2\x84\xb9) (tests|pass|fail|skipped) (\d+)\r?$", data, re.M)}
inputs = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
          for folder in (area, area.parent / "notify") for p in sorted(folder.rglob("*"))
          if p.is_file() and "evidence" not in p.parts}
inputs["package-lock.json"] = hashlib.sha256((root / "package-lock.json").read_bytes()).hexdigest()
receipt = {"command": command, "exitCode": result.returncode, "counts": counts,
           "baseCommit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip(),
           "nodeVersion": subprocess.check_output(["node", "--version"], text=True).strip(),
           "durationSeconds": round(time.monotonic() - started, 3), "log": str(log_path),
           "logSha256": hashlib.sha256(data).hexdigest(), "inputs": inputs}
receipts = area / "evidence"
receipts.mkdir(exist_ok=True)
path = receipts / f"{name}.json"
encoded = (json.dumps(receipt, indent=2) + "\n").encode()
path.write_bytes(encoded)
sha = hashlib.sha256(encoded).hexdigest()
match = hashlib.sha256(path.read_bytes()).hexdigest() == sha and hashlib.sha256(log_path.read_bytes()).hexdigest() == receipt["logSha256"]
print(f'{"PASS" if result.returncode == 0 and match else "FAIL"} {name} counts={json.dumps(counts,separators=(",", ":"))} sha={sha} duration={receipt["durationSeconds"]}s receipt={path} hashes={"match" if match else "mismatch"}')
sys.exit(result.returncode if match else 1)
