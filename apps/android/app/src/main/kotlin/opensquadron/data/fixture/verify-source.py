#!/usr/bin/env python3
"""Headless preflight only; Kotlin execution belongs to run-box."""
import hashlib
import json
from pathlib import Path
import re
import time

start = time.monotonic()
area = Path(__file__).resolve().parent
root = next(p for p in area.parents if (p / 'OWNERS.md').is_file())
checks = []
def check(name, condition):
    checks.append({'name': name, 'pass': bool(condition)})

core = root / 'packages/contracts/fixtures/core'
index = json.loads((core / 'index.json').read_text())
inputs = [core / 'index.json', *(core / n for n in sorted(index)),
          root / 'apps/android/chaincore/model/src/main/kotlin/opensquadron/chaincore/model/GeneratedModels.kt',
          root / 'apps/android/app/build.gradle.kts', root / 'apps/android/chaincore/build.gradle.kts']
inputs += sorted((area / 'assets').rglob('*.json'))
values = {n: json.loads((core / n).read_text()) for n in index}
extra = {p.stem: json.loads(p.read_text()) for p in (area / 'assets').rglob('*.json')}
check('core-index', set(index) == {'snapshot.json', 'proposals.json', 'positions.json', 'findings.json'})
check('snapshot', extra['overview']['snapshot'] == values['snapshot.json'])
check('pending-count', extra['overview']['pendingCount'] == sum(p['status'] in ('active', 'approved') for p in values['proposals.json']))
check('nav', extra['overview']['navUsd'] == extra['risk']['navUsd'])
for mint, reading in extra['prices'].items():
    check('reading-' + mint, isinstance(reading['value'], str) and all(k in reading for k in ('source', 'observedAt', 'stale', 'endpoint')))
check('composite-build-path', (area / '../../../../../../../chaincore').resolve() == root / 'apps/android/chaincore')
check('repository-root-path', (area / '../../../../../../../../..').resolve() == root)
check('jvm-test-present', len(list((area / 'src/test/kotlin').rglob('*Test.kt'))) == 1)
for path in [*sorted((area.parent / 'api').glob('*.kt')), area / 'FixtureRepositories.kt']:
    check('package-' + path.name, bool(re.search(r'^package opensquadron\.data\.(api|fixture)$', path.read_text(), re.M)))
    check('no-floating-money-' + path.name, not re.search(r'\b(Double|Float|toDouble|toFloat)\b', path.read_text()))
inputs += [*sorted((area.parent / 'api').glob('*.kt')), area / 'FixtureRepositories.kt', area / 'build.gradle.kts', area / 'settings.gradle.kts', *sorted((area / 'src/test/kotlin').rglob('*.kt'))]
receipt = {'instrument': 'source-preflight (no Kotlin compilation)', 'checks': checks,
           'inputs': {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in inputs}}
out = area / 'evidence/source-preflight.json'
out.parent.mkdir(exist_ok=True)
out.write_text(json.dumps(receipt, indent=2) + '\n')
sha = hashlib.sha256(out.read_bytes()).hexdigest()
passed = sum(c['pass'] for c in checks)
print(f'{"PASS" if passed == len(checks) else "FAIL"} source-preflight checks={passed}/{len(checks)} sha={sha} duration={time.monotonic()-start:.3f}s receipt={out}')
raise SystemExit(0 if passed == len(checks) else 1)
