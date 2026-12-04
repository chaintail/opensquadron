import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
const root=new URL('./',import.meta.url);
const code=await readFile(new URL('dist/core.js',root),'utf8');
const files=JSON.parse(await readFile(new URL('dist/inputs.json',root),'utf8'));
const sha=value=>createHash('sha256').update(value).digest('hex');
function context() {const ctx=vm.createContext({});vm.runInContext(code,ctx,{timeout:10000});return ctx;}
const evaluate=async (input,ctx=context())=> {ctx.input=input;return vm.runInContext('JS0.run(input)',ctx,{timeout:10000});};
test('one browser bundle has no external imports and matches every v1 Squads case',async()=>{
  const result=await evaluate(files);
  assert.equal(result.status,'pass');
  assert.equal(result.files.length,5);
  assert.equal(result.files.reduce((n,f)=>n+f.passed,0),115);
});
test('changing an expected instruction byte fails the gate and names the case',async()=>{
  const changed=structuredClone(files);
  const file=changed.find(f=>f.name==='squads/ix.json');
  file.cases[0].expected.dataHex='ff'+file.cases[0].expected.dataHex.slice(2);
  const result=await evaluate(changed);
  assert.equal(result.status,'fail');
  const failed=result.files.find(f=>f.file===file.name);
  assert.equal(failed.passed,failed.total-1);
  assert.equal(failed.cases[0].status,'fail');
});
test('omitted, empty, unknown and duplicate vector files never produce pass',async()=>{
  assert.equal((await evaluate(files.slice(1))).status,'fail');
  assert.equal((await evaluate(files.map(f=>({...f,cases:[]})))).status,'fail');
  assert.equal((await evaluate([...files.slice(1),files[1]])).status,'fail');
  assert.equal((await evaluate(files.map(f=>({...f,name:'unknown.json'})))).status,'fail');
});
test('PDA derivation checks curve rejection and exact u64 values',async()=>{
  const ctx=context();
  const pda=files.find(f=>f.name==='squads/pda.json');
  assert.ok(pda.cases.some(c=>c.expected.bump<255));
  ctx.input=pda.cases;
  assert.equal(vm.runInContext('input.every(c=>JS0.derive(c.input).bump===c.expected.bump)',ctx),true);
  const changed=structuredClone(files);
  changed[0].cases[0].expected.bump=0;
  assert.equal((await evaluate(changed)).status,'fail');
});
test('UTF-8, Latin-1 and base64 shims work without Node or Web globals',()=>{
  const ctx=context();
  assert.equal(vm.runInContext("new TextDecoder('utf-8',{fatal:true}).decode(new TextEncoder().encode('承認 — 🛩'))",ctx),'承認 — 🛩');
  assert.throws(()=>vm.runInContext("new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array([0xc0,0x80]))",ctx));
  assert.equal(vm.runInContext("atob(btoa('\\x00\\xff'))",ctx),'\x00\xff');
  assert.throws(()=>vm.runInContext("btoa('承')",ctx));
  assert.equal(vm.runInContext("['fetch','XMLHttpRequest','WebSocket','require','process'].every(k=>typeof globalThis[k]==='undefined')",ctx),true);
});
test('vector files match their independent manifest and declared case counts',async()=>{
  const directory=new URL('../../../packages/vectors/out/squads/',root);
  const manifest=JSON.parse(await readFile(new URL('manifest.json',directory),'utf8'));
  for(const file of files){
    const name=file.name.slice('squads/'.length), raw=await readFile(new URL(name,directory));
    assert.equal(sha(raw),manifest.files[name].sha256);
    assert.equal(file.sha256,sha(raw));
    assert.equal(file.cases.length,manifest.files[name].cases);
  }
});
