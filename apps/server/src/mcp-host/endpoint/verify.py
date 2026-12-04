#!/usr/bin/env python3
"""Run an MCP-01 job with a bounded summary and hashed evidence."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time

name, *command = sys.argv[1:]
root = Path(__file__).resolve().parent
repo = root.parents[4]
evidence = root / 'evidence'
evidence.mkdir(exist_ok=True)
log = Path('/tmp') / f'MCP-01-{name}.log'
started = time.monotonic()
with log.open('w') as output:
    result = subprocess.run(command, stdout=output, stderr=subprocess.STDOUT)
counts = {}
for line in log.read_text().splitlines():
    matched = re.search(r'(?:ℹ |# )(tests|pass|fail|skipped) (\d+)', line)
    if matched:
        key, value = matched.groups()
        counts[key] = counts.get(key, 0) + int(value)
    for key, value in re.findall(r'\b(tools|instruments|rpc)=(\d+)', line):
        counts[key] = int(value)
inputs = {}
for area in [root, repo / 'packages/mcp/src/tools']:
    for path in sorted(area.rglob('*')):
        if path.is_file() and 'evidence' not in path.parts and path.suffix in ['.ts', '.py']:
            inputs[str(path.relative_to(repo))] = hashlib.sha256(path.read_bytes()).hexdigest()
inputs['package-lock.json'] = hashlib.sha256((repo / 'package-lock.json').read_bytes()).hexdigest()
base = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=repo, capture_output=True, text=True, check=True).stdout.strip()
outputs = {}
if name == 'live' and result.returncode == 0:
    path = evidence / 'live-mainnet.json'
    outputs[str(path.relative_to(repo))] = hashlib.sha256(path.read_bytes()).hexdigest()
receipt = evidence / f'{name}.json'
receipt.write_text(json.dumps({'command': command, 'exit': result.returncode,
    'baseCommit': base, 'outputs': outputs,
    'log': str(log), 'logSha256': hashlib.sha256(log.read_bytes()).hexdigest(),
    'inputs': inputs, 'counts': counts, 'durationSeconds': round(time.monotonic() - started, 3)}, indent=2) + '\n')
print(f'{"PASS" if result.returncode == 0 else "FAIL"} {name} exit={result.returncode} counts={json.dumps(counts,separators=(",",":"))} sha256={hashlib.sha256(receipt.read_bytes()).hexdigest()} duration={time.monotonic()-started:.1f}s receipt={receipt}')
sys.exit(result.returncode)
