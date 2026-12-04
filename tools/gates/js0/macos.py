#!/usr/bin/env python3
"""Run only the offline JavaScriptCore gate in an isolated macOS VM directory."""
import hashlib, json, pathlib, subprocess, time
root=pathlib.Path(__file__).resolve().parent
host='dev-mac'
remote='/tmp/opensquadron-G-JS0-'+str(time.time_ns())
def call(*args): return subprocess.run(args,check=True,capture_output=True,text=True).stdout
# No GUI, simulator, Xcode project, signing, network port, or heavy lease is used.
assert call('ssh','-o','BatchMode=yes','-o','ConnectTimeout=10',host,'uname -s').strip()=='Darwin'
call('ssh',host,'mkdir -m 700 '+remote)
try:
    for path in [root/'Runner.swift',root/'dist/core.js',root/'dist/inputs.json']:
        call('scp','-q',str(path),host+':'+remote+'/'+path.name)
    run=subprocess.run(['ssh',host,'cd '+remote+' && swift Runner.swift core.js inputs.json result.json'],capture_output=True,text=True)
    print(run.stdout)
    if run.stderr: print(run.stderr)
    # Retrieve a failure receipt as well; never report Node evidence as a JSC pass.
    call('scp','-q',host+':'+remote+'/result.json',str(root/'evidence/macos-result.json'))
    result=json.loads((root/'evidence/macos-result.json').read_text())
    for name,expected in [('core.js',result['bundle']['sha256']),('inputs.json',result['inputsSha256'])]:
        assert hashlib.sha256((root/'dist'/name).read_bytes()).hexdigest()==expected, 'VM byte integrity mismatch'
    assert hashlib.sha256((root/'Runner.swift').read_bytes()).hexdigest()==result['runnerSha256'], 'VM runner hash mismatch'
    print('VM bundle, inputs and runner hashes MATCH')
    if run.returncode: raise SystemExit(run.returncode)
finally:
    # Only our newly created task directory; no shared pointers or lease state.
    cleanup="import pathlib,shutil; p=pathlib.Path('"+remote+"'); assert p.parent==pathlib.Path('/tmp') and p.name.startswith('opensquadron-G-JS0-'); shutil.rmtree(p)"
    call('ssh',host,"python3 -c \""+cleanup+"\"")
    print('VM isolated directory removed; no lease acquired or active pointer created')
