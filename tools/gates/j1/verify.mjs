import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadSnapshot } from '@opensquadron/testkit';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { proofEntries } from '../../../scripts/verify/files.mjs';
import { hash, coders, IDL, PROGRAM, ata, transactionKeys, keeperInstructions, checkCap } from './core.mjs';
import { verified, finalizedTransaction, save } from './rpc.mjs';
const file='proof/gates/j1.json',p=JSON.parse(readFileSync(file,'utf8'));
assert.equal(p.status,'PASS',p.failure?.message);
assert.ok(Object.values(p.acceptance).every(Boolean),'All measured acceptance predicates must pass');
assert.equal(p.finalPosition.owner,p.vault);assert.equal(p.finalPosition.sizeUsdRaw,'0');
assert.equal(p.finalBalances.vaultUsdcRaw,'0');assert.equal(p.finalBalances.vaultLamports,p.preflight.rents['0']);
assert.equal(p.openItems.pendingTransaction,null);assert.equal(p.openItems.requests.length,0);
checkCap(p.spent,{sol:0n,usdc:0n});
assert.equal(p.remainingAccounts.length,4);
const residual=p.remainingAccounts.reduce((sum,a)=>sum+BigInt(a.lamports),0n);
const fees=p.transactions.reduce((sum,t)=>sum+BigInt(t.feeLamports),0n);
assert.equal(String(residual+fees),p.spent.sol,'Net SOL outflow equals remaining rent plus our transaction fees');
assert.equal(String(p.transactions.reduce((sum,t)=>sum+BigInt(t.attributedRigDebit.usdcRaw),0n)),p.spent.usdc);
let receipts=0;
function verifyReceipts(value){
  if(!value||typeof value!=='object')return;
  if(value.path&&value.sha256){assert.ok(value.path.startsWith('tools/gates/j1/'));assert.equal(hash(readFileSync(value.path)),value.sha256,`Receipt hash mismatch: ${value.path}`);receipts++;}
  for(const child of Object.values(value))verifyReceipts(child);
}
verifyReceipts(p);
const snapshot=loadSnapshot('jupiter'),c=coders(Buffer.from(snapshot.accounts[IDL.toBase58()].data,'base64'));
assert.equal(hash(Buffer.from(snapshot.accounts[IDL.toBase58()].data,'base64')),p.preflight.idlSha256,'IDL changed; acceptance needs current IDL fixture');
const entries=proofEntries(p,file),unique=[...new Map(entries.map(e=>[e.signature,e])).values()];
const terminal=Object.values(p.requests);
for(const r of terminal){
  assert.ok(r.fillDelaySeconds>=0&&r.fillDelaySeconds<=600);
  const observed=[];
  for(const k of r.keeperTransactions){const tx=JSON.parse(readFileSync(k.transaction.path,'utf8'));for(const ix of [...tx.transaction.message.instructions,...(tx.meta.innerInstructions??[]).flatMap(g=>g.instructions)])ix.bytes=bs58.decode(ix.data);observed.push(...keeperInstructions(tx,r.address,c));}
  if(r.status==='FILLED'){
    assert.ok(observed.some(i=>i.name===(r.close?'decreasePosition4':'increasePosition4')));
    assert.equal(r.afterPosition.owner,p.vault);
    assert.ok(r.close?r.afterPosition.sizeUsdRaw==='0':BigInt(r.afterPosition.sizeUsdRaw)>0n);
  }else assert.ok(observed.some(i=>/^closePositionRequest/.test(i.name)));
}
for(const t of p.transactions){
  const tx=JSON.parse(readFileSync(t.transaction.path,'utf8')),keys=transactionKeys(tx),i=keys.indexOf(p.rig);
  assert.equal(String(BigInt(tx.meta.preBalances[i])-BigInt(tx.meta.postBalances[i])),t.attributedRigDebit.lamports);
  assert.equal(tx.meta.err,null);assert.ok(t.transactionBytes<=1232);
  const sim=JSON.parse(readFileSync(t.simulation.path,'utf8'));assert.equal(sim.value.err,null);
}
if(process.argv.includes('--live')){
  for(const entry of unique){const tx=await finalizedTransaction(entry.signature);assert.ok(tx,entry.signature);assert.equal(tx.meta.err,null);const keys=transactionKeys(tx);assert.ok(keys.slice(0,tx.transaction.message.header.numRequiredSignatures).includes(entry.signer));assert.ok(keys.includes(entry.programId));}
  const read=await verified([new PublicKey(p.position),new PublicKey(p.vault),ata(new PublicKey(p.vault)),...terminal.map(r=>new PublicKey(r.address))]);
  if(read.accounts[0])assert.equal(c.accounts.decode('Position',Buffer.from(read.accounts[0].data,'base64')).sizeUsd.toString(),'0');
  assert.equal(read.accounts[1].lamports,p.preflight.rents['0']);
  assert.equal(Buffer.from(read.accounts[2].data,'base64').readBigUInt64LE(64),0n);
  assert.ok(read.accounts.slice(3).every(a=>a===null));
}
const receipt={status:'PASS',instrument:process.argv.includes('--live')?'Finalized transactions at both public RPCs plus pinned receipts':'Pinned receipts and exact instruction decoding',proof:{path:file,sha256:hash(readFileSync(file))},receipts,transactions:unique.length,acceptance:p.acceptance};
save('tools/gates/j1/receipts/acceptance.json',receipt);
