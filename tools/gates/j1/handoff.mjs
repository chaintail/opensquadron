import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { hash } from './core.mjs';
import { save } from './rpc.mjs';
const root='tools/gates/j1';
const p=JSON.parse(readFileSync('proof/gates/j1.json','utf8'));
assert.equal(p.status,'PASS');
assert.equal(p.openItems.requests.length,0);assert.equal(p.openItems.positionSizeUsdRaw,'0');
assert.equal(p.openItems.pendingTransaction,null);assert.equal(existsSync(`${root}/.run-lock`),false);
const checks=[];
for(const name of ['npm-ci','offline-final.log','workspace-tests.log','typecheck.log','acceptance-final.log','acceptance-offline-final.log','guards-final.log','repository-verifier-control.log']){
  const path=`${root}/receipts/${name}.json`,r=JSON.parse(readFileSync(path,'utf8'));
  assert.equal(r.status,'PASS');assert.equal(hash(readFileSync(r.log)),r.sha256??r.sha);
  checks.push({path,sha256:hash(readFileSync(path))});
}
const inputs=[];
for(const name of readdirSync(root).filter(n=>n.endsWith('.mjs'))){const path=`${root}/${name}`;const result=spawnSync(process.execPath,['--check',path],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);inputs.push({path,sha256:hash(readFileSync(path))});}
assert.equal(hash(readFileSync(p.stateReceipt.path)),p.stateReceipt.sha256);
save(`${root}/receipts/handoff.json`,{status:'PASS',checks,inputs,proof:{path:'proof/gates/j1.json',sha256:hash(readFileSync('proof/gates/j1.json'))},state:p.stateReceipt,acceptance:p.acceptance,remainingAccounts:p.remainingAccounts,spent:p.spent,openItems:p.openItems});
