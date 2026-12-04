#!/usr/bin/env python3
"""Capture a job without streaming logs; retain hashed evidence."""
import hashlib, json, pathlib, subprocess, sys, time
name, *command = sys.argv[1:]
root = pathlib.Path(__file__).resolve().parent
out = root / 'evidence'
out.mkdir(exist_ok=True)
start = time.monotonic()
log = out / (name + '.log')
with log.open('wb') as stream:
    run = subprocess.run(command, stdout=stream, stderr=subprocess.STDOUT)
receipt = out / (name + '.json')
data = {'command': command, 'exitCode': run.returncode, 'durationMs': round((time.monotonic()-start)*1000, 3), 'log': str(log.relative_to(root)), 'logSha256': hashlib.sha256(log.read_bytes()).hexdigest()}
receipt_bytes=(json.dumps(data, indent=2)+'\n').encode()
receipt.write_bytes(receipt_bytes)
assert hashlib.sha256(receipt.read_bytes()).digest()==hashlib.sha256(receipt_bytes).digest(), 'Receipt write mismatch'
assert hashlib.sha256(log.read_bytes()).hexdigest()==data['logSha256'], 'Log write mismatch'
print(f"{'PASS' if run.returncode == 0 else 'FAIL'} {name} count=1 sha={hashlib.sha256(receipt.read_bytes()).hexdigest()} duration={data['durationMs']/1000:.3f}s receipt={receipt}")
sys.exit(run.returncode)
