import subprocess,time,hashlib,json,pathlib,sys,re
name=sys.argv[1]; command=sys.argv[2:]; root=pathlib.Path('/home/claude/code/opensquadron-wt/FIX-SQUADS'); proof=root/'packages/squads/src/write/proof/fix-squads'; proof.mkdir(parents=True,exist_ok=True)
log=proof/(name+'.log'); start=time.monotonic()
with log.open('wb') as f:
 p=subprocess.run(command,cwd=root,stdout=f,stderr=subprocess.STDOUT)
data=log.read_bytes(); counts={k:int(v) for k,v in re.findall(r'ℹ (tests|pass|fail) (\d+)',data.decode(errors='replace'))}; sha=hashlib.sha256(data).hexdigest(); receipt=proof/(name+'.json'); receipt.write_text(json.dumps({'command':command,'exitCode':p.returncode,'durationSeconds':round(time.monotonic()-start,2),'log':str(log),'sha256':sha,'counts':counts},indent=2)+'\n')
print(f'{"PASS" if p.returncode==0 else "FAIL"} job={name} counts={counts or {"jobs":1}} exit={p.returncode} sha256={sha} duration={time.monotonic()-start:.2f}s receipt={receipt}',flush=True)
sys.exit(p.returncode)
