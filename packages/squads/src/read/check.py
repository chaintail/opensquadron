"""Run a check with bounded terminal output and a hashed receipt; logs stay outside the repository."""
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import time

name, *command = sys.argv[1:]
if not re.fullmatch(r'[a-z0-9-]+', name) or not command:
    raise SystemExit('usage: python3 packages/squads/src/read/check.py NAME COMMAND ...')
root = pathlib.Path('/tmp/sq01-receipts')
root.mkdir(exist_ok=True)
log = root / (name + '.log')
receipt = root / (name + '.json')
started = time.monotonic()
with log.open('w') as stream:
    try:
        code = subprocess.run(command, stdout=stream, stderr=subprocess.STDOUT, timeout=600).returncode
    except subprocess.TimeoutExpired:
        code = 124
data = log.read_bytes()
counts = {key: int(value) for key, value in re.findall(r'^(?:# |ℹ )(tests|pass|fail) (\d+)$', data.decode(errors='replace'), re.M)}
record = {'status': 'PASS' if code == 0 else 'FAIL', 'command': command, 'exitCode': code,
          'counts': counts, 'durationSec': round(time.monotonic() - started, 2),
          'log': str(log), 'logSha256': hashlib.sha256(data).hexdigest()}
receipt.write_text(json.dumps(record, indent=2) + '\n')
print(f"{record['status']} {name} counts={json.dumps(counts, separators=(',', ':'))} sha={hashlib.sha256(receipt.read_bytes()).hexdigest()} duration={record['durationSec']}s receipt={receipt}")
sys.exit(code)
