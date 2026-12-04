#!/usr/bin/env python3
"""Verify only pinned evidence and current gate inputs, without dumping them."""
import hashlib,json,pathlib,sys
root=pathlib.Path(__file__).resolve().parent
repo=root.parents[2]
manifest=json.loads((root/'evidence/manifest.json').read_text())
errors=[]
for name,expected in manifest.items():
    path=repo/name
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest()!=expected: errors.append(name)
proof=json.loads((repo/'proof/gates/js0.json').read_text())
for name,expected in proof['sourceSha256'].items():
    if hashlib.sha256((repo/name).read_bytes()).hexdigest()!=expected:errors.append(name)
for file in proof['files']:
    path=repo/'packages/vectors/out'/file['file']
    if hashlib.sha256(path.read_bytes()).hexdigest()!=file['sha256']:errors.append(str(path))
assert proof['status']=='pass' and proof['passed']==proof['total']==115
print(f"{'FAIL' if errors else 'PASS'} js0 evidence count={len(manifest)} match={len(manifest)-len(errors)} mismatch={len(errors)} sha={hashlib.sha256((root/'evidence/manifest.json').read_bytes()).hexdigest()} receipt={root/'evidence/manifest.json'}")
if errors:print('\n'.join(errors));sys.exit(1)
