#!/usr/bin/env python3
"""Static preflight here; compilation and JVM/app checks only through the CI-box gate."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

AREA = Path(__file__).resolve().parent
ROOT = AREA.parents[4]
PROOF = AREA / 'proof'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def receipt(name, data):
    PROOF.mkdir(exist_ok=True)
    path = PROOF / (name + '.json')
    content = (json.dumps(data, indent=2, sort_keys=True) + '\n').encode()
    path.write_bytes(content)
    digest = hashlib.sha256(content).hexdigest()
    assert sha(path) == digest, 'receipt hash mismatch'
    path.with_suffix('.sha256').write_text(digest + '  ' + str(path.relative_to(ROOT)) + '\n')
    return path.relative_to(ROOT), digest


def preflight():
    checks = []
    inputs = {}

    def check(condition, name):
        if not condition:
            raise ValueError(name)
        checks.append(name)

    def pin(path):
        inputs[str(path.relative_to(ROOT))] = sha(path)

    branch = subprocess.check_output(['git', 'branch', '--show-current'], cwd=ROOT, text=True).strip()
    check(branch == 'task/A-05', 'task branch')
    changed = subprocess.check_output(['git', 'diff', '--name-only', 'HEAD'], cwd=ROOT, text=True).splitlines()
    changed += subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard'], cwd=ROOT, text=True).splitlines()
    prefix = str(AREA.relative_to(ROOT)) + '/'
    check(all(path.startswith(prefix) for path in changed), 'ownership of all changed paths')
    for path in sorted(AREA.rglob('*.kt')):
        relative = path.relative_to(AREA)
        text = path.read_text()
        check(str(relative).startswith(('src/main/kotlin/', 'src/test/kotlin/')), f'Kotlin source set {relative}')
        check('package opensquadron.chaincore.decode.core\n' in text, f'Kotlin package {relative}')
        check(not re.search(r'\b(Double|Float|toDouble|toFloat)\b', text), f'no floating money {relative}')
        pin(path)
    build = ROOT / 'apps/android/chaincore/build.gradle.kts'
    check('"decode/core"' in build.read_text(), 'owned area wired into chaincore')
    pin(build)
    shared = ROOT / 'packages/decode/src/words/wording.json'
    bundled = AREA / 'src/main/resources/opensquadron/decode/wording.json'
    check(sha(shared) == sha(bundled), 'bundled wording hash match')
    json.loads(bundled.read_text())
    pin(shared)
    pin(bundled)
    license_file = AREA / 'LICENSE.public-v4-client'
    check(sha(license_file) == sha(ROOT / 'packages/decode/src/core/LICENSE.public-v4-client'), 'MIT notice preserved')
    pin(license_file)
    total = 0
    families = ('decode-core', 'decode-jupiter')
    for family in families:
        base = ROOT / 'packages/vectors/out' / family
        manifest_path = base / 'manifest.json'
        manifest = json.loads(manifest_path.read_text())
        pin(manifest_path)
        for name, entry in manifest['files'].items():
            path = base / name
            check(sha(path) == entry['sha256'], f'vector hash match {family}/{name}')
            data = json.loads(path.read_text())
            check(len(data['cases']) == entry['cases'], f'vector count {family}/{name}')
            total += len(data['cases'])
            pin(path)
    check(total == 107, '107 decode vectors')
    msg_path = ROOT / 'packages/vectors/out/squads/message.json'
    messages = json.loads(msg_path.read_text())
    check(len(messages['cases']) == 5, 'five stored-message vectors')
    check(any(len(case['input']['lookupTables']) == 2 for case in messages['cases']), 'two-table ordering coverage')
    pin(msg_path)
    # JVM tests use the exact TypeScript expectations; no re-generated decoder oracle.
    snapshot_path = ROOT / 'packages/decode/src/words/words.test.ts.snapshot'
    snapshots = [json.loads(value) for value in re.findall(r'= `\n([\s\S]*?)\n`;', snapshot_path.read_text())]
    check(len(snapshots) == 2, 'action and push wording snapshots parse')
    pin(snapshot_path)
    for path in (
        ROOT / 'packages/contracts/fixtures/core/proposals.json',
        ROOT / 'apps/android/chaincore/accounts/src/main/kotlin/opensquadron/chaincore/accounts/StoredAccounts.kt',
        ROOT / 'apps/android/chaincore/model/src/main/kotlin/opensquadron/chaincore/model/GeneratedModels.kt',
        ROOT / 'apps/android/chaincore/tx/wire/src/main/kotlin/opensquadron/chaincore/tx/wire/WireTypes.kt',
        ROOT / 'apps/android/chaincore/rpc/src/main/kotlin/opensquadron/chaincore/rpc/Pda.kt',
        ROOT / 'ops/run-box/android-gate.sh', ROOT / 'ops/run-box/android-gate-remote.sh',
        Path(__file__).resolve(),
    ):
        pin(path)
    return {'status': 'PASS', 'checks': checks, 'decodeVectors': total, 'messageVectors': 5,
            'inputs': inputs, 'claim': 'Static layout, JSON, ownership and hash checks; no Kotlin execution on this host.'}


def gate(precheck):
    command = ['ops/run-box/android-gate.sh', str(ROOT), 'A-05']
    result = subprocess.run(command, cwd=ROOT, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    log = PROOF / 'gate-driver.log'
    log.write_text(result.stdout)
    match = re.search(r'^ANDROID-GATE (PASS|FAIL) chaincore=(\S+) app=(\S+) duration=(\S+) log=(\S+)$', result.stdout, re.M)
    data = {'command': command, 'exitCode': result.returncode, 'driverLog': str(log.relative_to(ROOT)),
            'driverSha256': sha(log), 'inputs': precheck['inputs'], 'status': 'FAIL'}
    if match:
        data.update(gateLine=match[0], status=match[1], chaincore=match[2], app=match[3])
        full_log = Path(match[5])
        if full_log.is_file():
            data.update(log=str(full_log), logSha256=sha(full_log))
    # Reading XML summaries is scoped to this gate's three new test suites, never whole logs.
    if result.returncode == 0 and match and match[1] == 'PASS':
        script = '''import json, pathlib, xml.etree.ElementTree as E
p=pathlib.Path.home()/'opensquadron-ci/A-05/src/apps/android/chaincore/build/test-results/test'
out={}
for name in ('DecoderVectorsTest','StoredMessagesTest','WordingRendererTest'):
 f=p/('TEST-opensquadron.chaincore.decode.core.'+name+'.xml')
 r=E.parse(f).getroot()
 out[name]={k:int(r.get(k,0)) for k in ('tests','failures','errors','skipped')}
print(json.dumps(out,sort_keys=True))
'''
        summary = subprocess.run(['ssh', '-o', 'BatchMode=yes', os.environ.get('OSQ_RUNBOX_HOST', 'run-box'),
                                  'python3', '-'], input=script, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if summary.returncode == 0:
            data['suites'] = json.loads(summary.stdout)
            if not all(v['tests'] > 0 and v['failures'] == v['errors'] == v['skipped'] == 0 for v in data['suites'].values()):
                data['status'] = 'FAIL'
        else:
            data.update(status='FAIL', summaryError=summary.stderr[-2000:])
    # A gate result is only valid for the unchanged pinned inputs.
    if any(sha(ROOT / path) != digest for path, digest in precheck['inputs'].items()):
        data.update(status='FAIL', error='Inputs changed during gate')
    return data


def main():
    start = time.monotonic()
    name = 'acceptance' if '--gate' in sys.argv else 'preflight'
    try:
        precheck = preflight()
        receipt('preflight', precheck)
        data = gate(precheck) if '--gate' in sys.argv else precheck
    except Exception as error:
        data = {'status': 'FAIL', 'error': str(error)}
    data['durationSeconds'] = round(time.monotonic() - start, 2)
    path, digest = receipt(name, data)
    if 'gateLine' in data and data['status'] == data['gateLine'].split()[1]:
        print(data['gateLine'] + f' sha={digest} receipt={path}')
    else:
        print(f"{data['status']} {name} checks={len(data.get('checks', []))} sha={digest} duration={data['durationSeconds']}s receipt={path}")
    return 0 if data['status'] == 'PASS' else 1


if __name__ == '__main__':
    sys.exit(main())
