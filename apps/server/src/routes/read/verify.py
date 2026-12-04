#!/usr/bin/env python3
"""Run one verification job with bounded output and a hashed receipt."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time

name, *command = sys.argv[1:]
root = Path(__file__).resolve().parent
evidence = root / 'evidence'
evidence.mkdir(exist_ok=True)
log = Path('/tmp') / f'SRV-03-{name}.log'
started = time.monotonic()
with log.open('w') as output:
    result = subprocess.run(command, stdout=output, stderr=subprocess.STDOUT)
digest = hashlib.sha256(log.read_bytes()).hexdigest()
counts = {}
with log.open() as output:
    for line in output:
        matched = re.search(r'(?:ℹ |# )(tests|pass|fail|skipped) (\d+)', line)
        if matched:
            counts[matched[1]] = int(matched[2])
inputs = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
          for p in sorted(root.rglob('*')) if p.is_file() and 'evidence' not in p.parts}
receipt = evidence / f'{name}.json'
receipt.write_text(json.dumps({'command': command, 'exit': result.returncode,
    'log': str(log), 'logSha256': digest, 'inputs': inputs, 'counts': counts,
    'durationSeconds': round(time.monotonic() - started, 3)}, indent=2) + '\n')
print(f'{"PASS" if result.returncode == 0 else "FAIL"} {name} exit={result.returncode} counts={json.dumps(counts,separators=(",",":"))} inputs={len(inputs)} sha256={hashlib.sha256(receipt.read_bytes()).hexdigest()} duration={time.monotonic()-started:.1f}s receipt={receipt}')
sys.exit(result.returncode)
