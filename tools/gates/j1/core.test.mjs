import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSnapshot, makeSvm, setupMultisig, fundVaultUsdc, runVaultTx, requireSuccess } from '@opensquadron/testkit';
import { writeFileSync } from 'node:fs';
import { coders, requestInstruction, positionPda, ata, IDL, checkCap, assertSame, nativeInteger, stringify, keeperInstructions, PROGRAM } from './core.mjs';
const snapshot=loadSnapshot('jupiter');
const c=coders(Buffer.from(snapshot.accounts[IDL.toBase58()].data,'base64'));
test('caps count exact attributed outflows, return credits, and the next send',()=>{
  checkCap({sol:'119999999',usdc:'11999999'},{sol:1n,usdc:1n});
  assert.throws(()=>checkCap({sol:'119999999',usdc:'0'},{sol:2n,usdc:0n}),/SPENDING_CAP/);
  assert.throws(()=>checkCap({sol:'0',usdc:'11000000'},{sol:0n,usdc:1000001n}),/SPENDING_CAP/);
  checkCap({sol:'-1',usdc:'0'},{sol:120000001n,usdc:12000000n});
  assert.throws(()=>nativeInteger(Number.MAX_SAFE_INTEGER+1),/Unsafe/);
});
test('endpoint disagreement is a Stop including absent versus present accounts',()=>{
  assertSame([{data:'AA',lamports:'1'}],[{data:'AA',lamports:'1'}]);
  assert.throws(()=>assertSame([null],[{data:'AA'}]),/ENDPOINT_MISMATCH/);
  assert.throws(()=>assertSame([{data:'AA'}],[{data:'AB'}]),/ENDPOINT_MISMATCH/);
});
test('local mainnet clone executes the exact request; measures rent and entirePosition encoding',async()=>{
  const svm=makeSvm({snapshot:'jupiter'}),squad=setupMultisig(svm);requireSuccess(squad.create);
  fundVaultUsdc(svm,squad,11000000n);
  const {request,instruction}=requestInstruction(c,squad.vaultPda,1n,{price:126100000n});
  const result=await runVaultTx(svm,squad,[instruction],{computeUnitLimit:300000});
  for(const step of Object.values(result.steps))requireSuccess(step);
  const position=svm.getAccount(positionPda(squad.vaultPda));
  const requestAccount=svm.getAccount(request),escrow=svm.getAccount(ata(request));
  assert.equal(c.accounts.decode('Position',Buffer.from(position.data)).owner.toBase58(),squad.vaultPda.toBase58());
  assert.equal(c.accounts.decode('Position',Buffer.from(position.data)).sizeUsd.toString(),'0');
  assert.equal(Buffer.from(escrow.data).readBigUInt64LE(64),10000000n);
  const close=requestInstruction(c,squad.vaultPda,2n,{close:true,price:133900000n});
  const decoded=c.instructions.decode(close.instruction.data);
  assert.equal(decoded.data.params.entirePosition,true);
  assert.equal(decoded.data.params.sizeUsdDelta.toString(),'0');
  writeFileSync('tools/gates/j1/receipts/local-rent.json',stringify({instrument:'LiteSVM pinned mainnet binaries; request execution only, no keeper',positionBytes:position.data.length,requestBytes:requestAccount.data.length,escrowBytes:escrow.data.length,positionLamports:position.lamports,requestLamports:requestAccount.lamports,escrowLamports:escrow.lamports,requestName:c.instructions.decode(instruction.data).name}));
});
test('keeper evidence requires exact instruction bytes and our request, not logs or missing accounts',()=>{
  const request=ata(PROGRAM).toBase58();
  const tx={meta:{err:null,loadedAddresses:{writable:[request],readonly:[]}},transaction:{message:{accountKeys:[PROGRAM.toBase58()],instructions:[{programIdIndex:0,accounts:[1],bytes:Buffer.concat([c.instructions.encode('closePositionRequest3',{})])}]}}};
  assert.equal(keeperInstructions(tx,request,c)[0].name,'closePositionRequest3');
  assert.deepEqual(keeperInstructions(tx,'unrelated',c),[]);
  tx.meta.err={InstructionError:[0,'InvalidArgument']};assert.deepEqual(keeperInstructions(tx,request,c),[]);
});
