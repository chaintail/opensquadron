#!/usr/bin/env python3
"""Build, precheck and measure the frozen v1 corpus in Apple's JavaScriptCore."""
import datetime, hashlib, json, pathlib, subprocess, sys
root=pathlib.Path(__file__).resolve().parent
repo=root.parents[2]
proof=repo/'proof/gates/js0.json'
def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def relative(path): return str(path.relative_to(repo))
manifest_path=repo/'packages/vectors/out/squads/manifest.json'
manifest=json.loads(manifest_path.read_text())
result={'gate':'G-JS0','status':'fail','route':'native-swift','measuredAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'scope':'F-03 Squads vectors-v1: PDA, accounts, instructions, inner messages, unsigned transactions','command':'python3 tools/gates/js0/job.py acceptance python3 tools/gates/js0/accept.py' + (' --reuse-native' if '--reuse-native' in sys.argv else ''),'vectorManifest':{'path':relative(manifest_path),'sha256':sha(manifest_path)},'files':[{'file':'squads/'+name,'sha256':entry['sha256'],'status':'fail','total':entry['cases'],'passed':0,'error':'JavaScriptCore acceptance has not completed'} for name,entry in manifest['files'].items()]}
def write():
    content=(json.dumps(result,indent=2)+'\n').encode()
    proof.write_bytes(content)
    assert hashlib.sha256(proof.read_bytes()).digest()==hashlib.sha256(content).digest()
write() # A failed re-run cannot leave an earlier pass as the route decision.
try:
    commands=[['node',str(root/'build.mjs')],['node',str(root/'precheck.mjs')],['node','--test',str(root/'gate.test.mjs')]]
    if '--reuse-native' not in sys.argv: commands.append(['python3',str(root/'macos.py')])
    for command in commands: subprocess.run(command,cwd=repo,check=True)
    native_path=root/'evidence/macos-result.json'
    native=json.loads(native_path.read_text())
    bundle=json.loads((root/'dist/bundle.json').read_text())
    assert native['runtime']['engine']=='JavaScriptCore' and native['runtime']['platform']=='macOS'
    assert native['bundle']['bytes']==bundle['bytes'] and native['bundle']['sha256']==bundle['sha256']==sha(root/'dist/core.js')
    assert native['inputsSha256']==bundle['inputsSha256']==sha(root/'dist/inputs.json')
    assert native['runnerSha256']==sha(root/'Runner.swift')
    assert len(native['files'])==len(manifest['files'])
    for file in native['files']:
        expected=manifest['files'][file['file'].split('/')[-1]]
        assert file['sha256']==expected['sha256'] and file['total']==expected['cases']
        assert len(file['cases'])==expected['cases'] and len({c['name'] for c in file['cases']})==expected['cases']
        assert file['passed']==sum(c['status']=='pass' for c in file['cases'])
    result.update({
        'status': native['status'],
        'route': 'embedded-javascriptcore' if native['status']=='pass' else 'native-swift',
        'bundle': native['bundle'],
        'runtime': native['runtime'],
        'files': native['files'],
        'inputsSha256': native['inputsSha256'],
        'runnerSha256': native['runnerSha256'],
        'nativeReceipt': {'path': relative(native_path), 'sha256': sha(native_path)},
        'comparison': 'Exact hex bytes for instructions, messages, unsigned wire transactions and account round trips; canonical JSON for decoded fields, account order, flags, addresses and bumps',
        'total': sum(f['total'] for f in native['files']),
        'passed': sum(f['passed'] for f in native['files']),
        'sourceSha256': {
            name: sha(repo/name) for name in bundle['esbuildInputs']
            if not name.startswith(('node_modules/', '<', '(disabled):'))
        },
        'lockfileSha256': sha(repo/'package-lock.json'),
        'limitations': [
            'A macOS JavaScriptCore result selects the iOS implementation route; it is not an iPhone device or signing pass.',
            'The scope is the five F-03 Squads v1 files; venue and semantic action decoders have their own gates.'
        ],
        'cleanup': 'Isolated macOS temporary directory removed. No GUI, simulator, lease, active pointer, transaction submission or paid service.'
    })
    assert result['status']=='pass' and result['passed']==result['total']==115
except BaseException as error:
    result['status']='fail';result['route']='native-swift';result['error']=str(error)
    write()
    raise
write()
print(f"PASS G-JS0 cases={result['passed']}/{result['total']} bundleBytes={result['bundle']['bytes']} runtimeMs={result['runtime']['vectorRunMs']:.3f} sha={sha(proof)} receipt={relative(proof)}")
