#!/usr/bin/env python3
"""Keep job output in a hashed receipt; print one summary line."""
import hashlib
import json
import pathlib
import subprocess
import sys
import time

name, *command = sys.argv[1:]
directory = pathlib.Path(__file__).parent / 'evidence'
directory.mkdir(exist_ok=True)
log = directory / f'{name}.log'
receipt = directory / f'{name}.json'
started = time.monotonic()
with log.open('w') as output:
    result = subprocess.run(command, stdout=output, stderr=subprocess.STDOUT)
record = dict(
    command=command,
    exit=result.returncode,
    duration=round(time.monotonic() - started, 3),
    log=str(log.relative_to(pathlib.Path.cwd())),
    sha256=hashlib.sha256(log.read_bytes()).hexdigest(),
)
data = (json.dumps(record, indent=2) + '\n').encode()
receipt.write_bytes(data)
digest = hashlib.sha256(data).hexdigest()
match = digest == hashlib.sha256(receipt.read_bytes()).hexdigest()
print(
    f"{'PASS' if result.returncode == 0 and match else 'FAIL'} {name} exit={result.returncode} "
    f"counts=1 sha={digest} duration={record['duration']}s receipt={receipt} hash={'match' if match else 'mismatch'}"
)
sys.exit(result.returncode or (0 if match else 1))
