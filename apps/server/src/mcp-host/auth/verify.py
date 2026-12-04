#!/usr/bin/env python3
"""Run a check without flooding the session; retain a hashed receipt and a private temporary log."""
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import time

root = pathlib.Path(__file__).resolve().parent
label, *command = sys.argv[1:]
if not re.fullmatch(r"[a-z0-9-]+", label) or not command:
    raise SystemExit("Usage: verify.py label command [args ...]")
started = time.monotonic()
with tempfile.NamedTemporaryFile(prefix=f"MCP-02-{label}-", suffix=".log", delete=False) as output:
    log = pathlib.Path(output.name)
    result = subprocess.run(command, stdout=output, stderr=subprocess.STDOUT)
data = log.read_bytes()
sha = hashlib.sha256(data).hexdigest()
sources = {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
           for path in sorted(root.rglob("*")) if path.is_file() and "evidence" not in path.parts and "__pycache__" not in path.parts}
text = data.decode(errors="replace")
counts = {name: int(match.group(1)) for name in ["tests", "pass", "fail", "skipped"]
          if (match := re.search(rf"^(?:#|ℹ) {name} (\d+)$", text, re.M))}
receipt = root / "evidence" / f"{label}.json"
receipt.parent.mkdir(exist_ok=True)
receipt.write_text(json.dumps({"command": command, "exit_code": result.returncode, "counts": counts,
    "log": str(log), "log_sha256": sha, "source_sha256": sources,
    "duration_seconds": round(time.monotonic() - started, 2)}, indent=2) + "\n")
print(f'{"PASS" if result.returncode == 0 else "FAIL"} {label} counts={json.dumps(counts, separators=(",", ":"))} sha={sha} duration={time.monotonic()-started:.2f}s receipt={receipt}')
raise SystemExit(result.returncode)
