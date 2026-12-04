import { readFileSync, existsSync, appendFileSync, mkdirSync, rmdirSync } from 'node:fs';
import { Keypair, PublicKey, SystemProgram, TransactionMessage, TransactionInstruction, VersionedTransaction, ComputeBudgetProgram } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import bs58 from 'bs58';
import { RIG, PROGRAM, POOL, SOL, COLLATERAL, USDC, ENDPOINTS, IDL, hash, stringify, nativeInteger, ata, positionPda, requestInstruction, jupiterInstruction, transactionKeys, keeperInstructions, checkCap, assertSame, coders } from './core.mjs';
import { rpc, verified, save, pause, finalizedTransaction } from './rpc.mjs';
import { preflight } from './preflight.mjs';
const ROOT='tools/gates/j1', STATE=`${ROOT}/state.json`, PROOF='proof/gates/j1.json';
const mode=process.argv[2]??'run';
const ms=squads.getMultisigPda({createKey:RIG})[0], vault=squads.getVaultPda({multisigPda:ms,index:0})[0];
let state=existsSync(STATE)?JSON.parse(readFileSync(STATE,'utf8')):{format:'opensquadron-j1-v1',status:'INCOMPLETE',rig:RIG.toBase58(),multisig:ms.toBase58(),vault:vault.toBase58(),position:positionPda(vault).toBase58(),spent:{sol:'0',usdc:'0'},steps:{},requests:{},transactions:[],startedAt:new Date().toISOString()};
let c,rig;
const persist=()=>save(STATE,state);
function evidence(name,value){const path=`${ROOT}/receipts/${name}.json`;const sha=save(path,value);return {path,sha256:sha};}
function amounts(read){return {rigLamports:read.accounts[0]?.lamports??'0',rigUsdcRaw:read.accounts[1]?Buffer.from(read.accounts[1].data,'base64').readBigUInt64LE(64).toString():'0',vaultLamports:read.accounts[2]?.lamports??'0',vaultUsdcRaw:read.accounts[3]?Buffer.from(read.accounts[3].data,'base64').readBigUInt64LE(64).toString():'0'};}
const balances=async()=>amounts(await verified([RIG,ata(RIG),vault,ata(vault)]));
function parsedPosition(account){if(!account)return {owner:vault.toBase58(),sizeUsdRaw:'0',collateralUsdRaw:'0',absent:true};if(account.owner!==PROGRAM.toBase58())throw new Error('Position program owner mismatch');const p=c.accounts.decode('Position',Buffer.from(account.data,'base64'));if(p.owner.toBase58()!==vault.toBase58())throw new Error('Position owner is not vault');return {owner:p.owner.toBase58(),sizeUsdRaw:p.sizeUsd.toString(),collateralUsdRaw:p.collateralUsd.toString(),entryPriceUsd6:p.price.toString(),dataSha256:hash(Buffer.from(account.data,'base64'))};}
async function position(){return parsedPosition((await verified([positionPda(vault)])).accounts[0]);}
async function confirm(signature){const deadline=Date.now()+180000;while(Date.now()<deadline){const responses=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getSignatureStatuses',[[signature],{searchTransactionHistory:true}])));for(const r of responses)if(r.value[0]?.err)throw new Error(`Finalization failed ${signature}: ${JSON.stringify(r.value[0].err)}`);if(responses.every(r=>r.value[0]?.confirmationStatus==='finalized')){const tx=await finalizedTransaction(signature);if(tx)return tx;}await pause(5000);}throw new Error(`Unresolved pending signature ${signature}`);}
function annotate(signature,programId= squads.PROGRAM_ID.toBase58(),signer=RIG.toBase58()){return {signature,programId,signer,expectedError:null};}
async function completePending(tx){
  const pending=state.pending, keys=transactionKeys(tx), i=keys.indexOf(RIG.toBase58());
  if(i<0||tx.meta.err)throw new Error('Pending transaction failed or rig missing');
  const debit=nativeInteger(tx.meta.preBalances[i])-nativeInteger(tx.meta.postBalances[i]);
  const tokenAmount=(rows)=>rows.filter(r=>r.owner===RIG.toBase58()&&r.mint===USDC.toBase58()).reduce((a,r)=>a+BigInt(r.uiTokenAmount.amount),0n);
  const usdcDebit=tokenAmount(tx.meta.preTokenBalances??[])-tokenAmount(tx.meta.postTokenBalances??[]);
  const spent={sol:String(BigInt(state.spent.sol)+debit),usdc:String(BigInt(state.spent.usdc)+usdcDebit)};
  const after=await balances();
  const record={...annotate(pending.signature,pending.programId),step:pending.label,slot:tx.slot,blockTime:tx.blockTime,feeLamports:String(tx.meta.fee),unitsConsumed:tx.meta.computeUnitsConsumed??null,accountCount:keys.length,transactionBytes:pending.bytes,rigBefore:pending.before,rigAfter:after,attributedRigDebit:{lamports:String(debit),usdcRaw:String(usdcDebit)},capBefore:pending.capBefore,simulation:pending.simulation,transaction:evidence(`tx-${pending.label}`,tx)};
  state.spent=spent;state.transactions.push(record);state.steps[pending.label]=record;delete state.pending;persist();
  appendFileSync(`${ROOT}/confirmed.jsonl`,JSON.stringify({step:record.step,...annotate(record.signature,record.programId),slot:record.slot,at:new Date().toISOString()})+'\n');
}
async function send(label,instructions,maxSol,maxUsdc=0n,programId=squads.PROGRAM_ID.toBase58()){
  if(state.steps[label])return state.steps[label];
  if(state.pending)throw new Error('A previous send is unresolved');
  checkCap(state.spent,{sol:maxSol,usdc:maxUsdc});
  const before=await balances();
  const block=await rpc(ENDPOINTS[0],'getLatestBlockhash',[{commitment:'finalized'}]);
  const message=new TransactionMessage({payerKey:RIG,recentBlockhash:block.value.blockhash,instructions:[ComputeBudgetProgram.setComputeUnitLimit({units:300000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:10000}),...instructions]}).compileToV0Message();
  // 300,000 * 10,000 micro-lamports / 1e6 = 3,000 lamports maximum priority fee.
  const tx=new VersionedTransaction(message);tx.sign([rig]);const bytes=tx.serialize();if(bytes.length>1232)throw new Error('Packet limit');
  const fee=await rpc(ENDPOINTS[0],'getFeeForMessage',[Buffer.from(message.serialize()).toString('base64'),{commitment:'finalized'}]);if(fee.value===null||nativeInteger(fee.value)>maxSol)throw new Error('Fee exceeds declared debit');
  const signature=bs58.encode(tx.signatures[0]);
  state.pending={label,signature,programId,before,bytes:bytes.length,lastValidBlockHeight:block.value.lastValidBlockHeight,capBefore:{spent:state.spent,next:{sol:String(maxSol),usdc:String(maxUsdc)}},simulation:null};persist();
  const sim=await rpc(ENDPOINTS[0],'simulateTransaction',[Buffer.from(bytes).toString('base64'),{encoding:'base64',commitment:'finalized',sigVerify:true,accounts:{encoding:'base64',addresses:[RIG.toBase58()]}}]);
  state.pending.simulation=evidence(`simulation-${label}`,sim);
  if(sim.value.err){state.lastFailure={step:label,error:sim.value.err,simulation:state.pending.simulation};delete state.pending;persist();throw new Error(`SIMULATION_REFUSAL ${label}: ${JSON.stringify(sim.value.err)}`);}
  const simulatedRig=sim.value.accounts?.[0];
  if(!simulatedRig||BigInt(before.rigLamports)-nativeInteger(simulatedRig.lamports)>maxSol){delete state.pending;persist();throw new Error('Simulated debit exceeds declared bound');}
  persist();
  const sent=await rpc(ENDPOINTS[0],'sendTransaction',[Buffer.from(bytes).toString('base64'),{encoding:'base64',skipPreflight:false,preflightCommitment:'finalized',maxRetries:3}]);if(sent!==signature)throw new Error('Send signature mismatch');
  await completePending(await confirm(signature));return state.steps[label];
}
async function price(){
  // Market projections are decoded independently. Signing accounts still go through verified().
  const views=[];
  for(const endpoint of ENDPOINTS){
    const response=await rpc(endpoint,'getMultipleAccounts',[[String(SOL),String(COLLATERAL),String(POOL)],{encoding:'base64',commitment:'finalized'}]);
    if(response.value.some(a=>!a||a.owner!==PROGRAM.toBase58()))throw new Error('Market account owner mismatch');
    const sol=c.accounts.decode('Custody',Buffer.from(response.value[0].data[0],'base64'));
    const collateral=c.accounts.decode('Custody',Buffer.from(response.value[1].data[0],'base64'));
    const pool=c.accounts.decode('Pool',Buffer.from(response.value[2].data[0],'base64'));
    if(!sol.pool.equals(POOL)||!collateral.pool.equals(POOL)||!sol.permissions.allowIncreasePosition||!sol.permissions.allowDecreasePosition||!collateral.permissions.allowIncreasePosition||!collateral.permissions.allowDecreasePosition)throw new Error('Venue open or close is disabled');
    const result=await rpc(endpoint,'getAccountInfo',[sol.dovesAgOracle.toBase58(),{encoding:'base64',commitment:'finalized'}]);
    const feed=Buffer.from(result.value.data[0],'base64');
    if(result.value.owner!=='DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e'||feed.length<190||!feed.subarray(8,40).equals(sol.mint.toBuffer()))throw new Error('Unexpected oracle');
    const p=feed.readBigUInt64LE(168),expo=feed.readInt8(176),timestamp=feed.readBigInt64LE(177);
    if(p<=0n||expo< -18||expo>6||BigInt(Math.floor(Date.now()/1000))-timestamp>90n||timestamp>BigInt(Math.floor(Date.now()/1000))+5n)throw new Error('Invalid or stale oracle');
    const usd6=expo+6>=0?p*10n**BigInt(expo+6):p/10n**BigInt(-expo-6);
    views.push({endpoint,usd6:String(usd6),sourceAt:String(timestamp),slot:result.context.slot,feed:sol.dovesAgOracle.toBase58(),dataSha256:hash(feed),maxRequestExecutionSec:pool.maxRequestExecutionSec.toString(),maxLeverageRaw:sol.pricing.maxLeverage.toString()});
  }
  const prices=views.map(v=>BigInt(v.usd6));const low=prices[0]<prices[1]?prices[0]:prices[1],high=prices[0]>prices[1]?prices[0]:prices[1];
  if(high*10000n>low*10100n)throw new Error('Market price spread exceeds 1 percent');
  state.priceObservations??=[];state.priceObservations.push({views,lowUsd6:String(low),highUsd6:String(high)});persist();return {low,high};
}
function innerFrom(record){return record.instructions.map(i=>new TransactionInstruction({programId:new PublicKey(i.programId),keys:i.keys.map(k=>({...k,pubkey:new PublicKey(k.pubkey)})),data:Buffer.from(i.data,'base64')}));}
async function vaultTransaction(label,build){
  state.vaultTransactions??={};
  if(!state.vaultTransactions[label]){
    const read=await verified([ms]);const m=squads.accounts.Multisig.deserialize(Buffer.from(read.accounts[0].data,'base64'))[0];
    if(m.threshold!==1||m.timeLock!==0||m.members.length!==1||!m.members[0].key.equals(RIG)||m.members[0].permissions.mask!==7)throw new Error('RJ configuration mismatch');
    const index=BigInt(m.transactionIndex.toString())+1n, instructions=await build(index);
    state.vaultTransactions[label]={index:String(index),instructions:instructions.map(i=>({programId:i.programId.toBase58(),keys:i.keys.map(k=>({...k,pubkey:k.pubkey.toBase58()})),data:i.data.toString('base64')}))};persist();
  }
  const record=state.vaultTransactions[label],index=BigInt(record.index),instructions=innerFrom(record);
  await send(`${label}-prepare`,[
    squads.instructions.vaultTransactionCreate({multisigPda:ms,transactionIndex:index,creator:RIG,vaultIndex:0,ephemeralSigners:0,transactionMessage:new TransactionMessage({payerKey:vault,recentBlockhash:PublicKey.default.toBase58(),instructions})}),
    squads.instructions.proposalCreate({multisigPda:ms,transactionIndex:index,creator:RIG}),
    squads.instructions.proposalApprove({multisigPda:ms,transactionIndex:index,member:RIG}),
  ],10000000n);
  if(!state.steps[`${label}-execute`]){
    const txPda=squads.getTransactionPda({multisigPda:ms,index})[0],proposal=squads.getProposalPda({multisigPda:ms,transactionIndex:index})[0];
    const v=await verified([ms,txPda,proposal]);
    const stored=squads.accounts.VaultTransaction.deserialize(Buffer.from(v.accounts[1].data,'base64'))[0];
    const decoded=stored.message.instructions.map(i=>({programId:stored.message.accountKeys[i.programIdIndex].toBase58(),accounts:[...i.accountIndexes].map(n=>stored.message.accountKeys[n].toBase58()),data:Buffer.from(i.data).toString('base64')}));
    assertSame(decoded,record.instructions.map(i=>({programId:i.programId,accounts:i.keys.map(k=>k.pubkey),data:i.data})));
    if(stored.vaultIndex!==0||stored.ephemeralSignerBumps.length!==0||!stored.multisig.equals(ms))throw new Error('Stored vault transaction identity mismatch');
    // SDK execute uses only the exact bytes just compared at both endpoints; no network fallback.
    const connection={getAccountInfo:async key=>{const i=[ms,txPda,proposal].findIndex(a=>a.equals(key));if(i<0)throw new Error('Unexpected SDK read');const a=v.accounts[i];return a?{data:Buffer.from(a.data,'base64'),owner:new PublicKey(a.owner),lamports:Number(nativeInteger(Number(a.lamports))),executable:a.executable,rentEpoch:0}:null;}};
    const {instruction}=await squads.instructions.vaultTransactionExecute({connection,multisigPda:ms,transactionIndex:index,member:RIG});
    await send(`${label}-execute`,[instruction],10000n);
  }
  return record;
}
async function history(request){
  const histories=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getSignaturesForAddress',[request,{commitment:'finalized',limit:30}])));
  const sigs=[...new Set(histories.flat().map(r=>r.signature))], records=[];
  for(const signature of sigs){const tx=await finalizedTransaction(signature);if(!tx)continue;
    for(const i of [...tx.transaction.message.instructions,...(tx.meta.innerInstructions??[]).flatMap(g=>g.instructions)])i.bytes=bs58.decode(i.data);
    const matched=keeperInstructions(tx,request,c).filter(i=>['increasePosition4','decreasePosition4'].includes(i.name)||/^closePositionRequest/.test(i.name));if(!matched.length)continue;
    const keys=transactionKeys(tx),signers=keys.slice(0,tx.transaction.message.header.numRequiredSignatures);
    records.push({...annotate(signature,PROGRAM.toBase58(),signers[0]),slot:tx.slot,blockTime:tx.blockTime,instructions:matched,signers,unitsConsumed:tx.meta.computeUnitsConsumed,transaction:evidence(`keeper-${request}-${tx.slot}`,tx)});
  } return records;
}
async function request(label,{close=false,unfillable=false,wide=false}={}){
  await vaultTransaction(label,async index=>{
    const mark=await price();const limit=unfillable?mark.high*100n:close?mark.high*(wide?150n:110n)/100n:mark.low*(wide?50n:90n)/100n;
    const built=requestInstruction(c,vault,index,{close,price:limit});state.requests[label]={address:built.request.toBase58(),close,unfillable,limitUsd6:String(limit),markUsd6:{low:String(mark.low),high:String(mark.high)},beforePosition:await position(),startedAt:Date.now(),status:'PREPARED'};persist();return [built.instruction];
  });
  const record=state.requests[label];if(['FILLED','REFUNDED'].includes(record.status))return record;
  record.status='PENDING';persist();
  const deadline=state.steps[`${label}-execute`].blockTime*1000+600000;
  let firstPoll=true;
  while(firstPoll||Date.now()<deadline){
    firstPoll=false;
    const read=await verified([new PublicKey(record.address),positionPda(vault)]), p=parsedPosition(read.accounts[1]);
    const present=read.accounts[0];
    if(!present){
      const records=await history(record.address);const expected=close?'decreasePosition4':'increasePosition4';
      const filled=records.find(r=>r.instructions.some(i=>i.name===expected));
      const refund=records.find(r=>r.instructions.some(i=>/^closePositionRequest/.test(i.name)));
      if(filled||refund){
        record.status=filled?'FILLED':'REFUNDED';record.keeperTransactions=records;record.afterPosition=p;record.balances=await balances();
        const executed=state.steps[`${label}-execute`];record.fillDelaySeconds=(filled??refund).blockTime-executed.blockTime;record.observedDelayMs=Date.now()-executed.blockTime*1000;
        if(filled&&((close&&p.sizeUsdRaw!=='0')||(!close&&BigInt(p.sizeUsdRaw)<=0n)))throw new Error('Keeper instruction and position disagree');
        persist();return record;
      }
    }
    record.lastObservation={at:new Date().toISOString(),requestExists:!!present,position:p,slots:read.slots};persist();await pause(5000);
  }
  throw new Error(`KEEPER_TIMEOUT ${label}: request may remain pending`);
}
async function sweep(){
  const p=await position();if(p.sizeUsdRaw!=='0')throw new Error('POSITION_OPEN: cleanup requires close');
  for(const r of Object.values(state.requests))if(!['FILLED','REFUNDED'].includes(r.status))throw new Error('REQUEST_PENDING: cleanup blocked');
  const b=await balances(),rent=state.preflight.rents['0'],usdc=BigInt(b.vaultUsdcRaw),sol=BigInt(b.vaultLamports)-BigInt(rent);
  await vaultTransaction('sweep',async()=>[...(usdc>0n?[createTransferInstruction(ata(vault),ata(RIG),vault,usdc)]:[]),...(sol>0n?[SystemProgram.transfer({fromPubkey:vault,toPubkey:RIG,lamports:sol})]:[])]);
  for(const [label,v] of Object.entries(state.vaultTransactions))await send(`reclaim-${label}`,[squads.instructions.vaultTransactionAccountsClose({multisigPda:ms,rentCollector:RIG,transactionIndex:BigInt(v.index)})],10000n);
  state.finalBalances=await balances();state.finalPosition=await position();
  const remaining=await verified([ms,vault,ata(vault),positionPda(vault)]);state.remainingAccounts=remaining.accounts.map((a,i)=>({address:[ms,vault,ata(vault),positionPda(vault)][i].toBase58(),role:['RJ multisig','vault rent floor','empty vault USDC ATA','closed Position'][i],lamports:a?.lamports??'0',dataBytes:a?Buffer.from(a.data,'base64').length:0,programOwner:a?.owner??null}));state.finishedAt=new Date().toISOString();persist();
}
function publish(){
  const {pending,...proof}=state;proof.stateReceipt={path:STATE,sha256:hash(readFileSync(STATE))};
  proof.acceptance={keeperIncrease:Object.values(state.requests).some(r=>!r.unfillable&&!r.close&&r.status==='FILLED'),keeperDecrease:Object.values(state.requests).some(r=>r.close&&r.status==='FILLED'),unfillableRefund:Object.values(state.requests).some(r=>r.unfillable&&r.status==='REFUNDED'),positionClosed:state.finalPosition?.sizeUsdRaw==='0',usdcSwept:state.finalBalances?.vaultUsdcRaw==='0'};
  proof.units={money:'USD6',collateral:'USDC raw atoms, 6 decimals',price:'USD6',lamports:'SOL atoms, 9 decimals',leverage:'sizeUsd / collateralUsd; maxLeverage uses basis points'};
  proof.minimumCollateral={documentedUsd:'10',source:'https://github.com/jup-ag/cli/blob/main/docs/perps.md',testedRequestUsdc:'10',testedSizeUsd:'11',boundaryMeasured:false};
  proof.openItems={pendingTransaction:pending?annotate(pending.signature,pending.programId):null,positionSizeUsdRaw:state.finalPosition?.sizeUsdRaw??state.currentPosition?.sizeUsdRaw??null,requests:Object.entries(state.requests).filter(([,r])=>!['FILLED','REFUNDED'].includes(r.status)).map(([name,r])=>({name,address:r.address,status:r.status}))};
  save(PROOF,proof);
}
if(!['run','preflight','cleanup'].includes(mode))throw new Error('Unknown mode');
let locked=false;
try{
  mkdirSync(`${ROOT}/.run-lock`);locked=true;
  const pre=await preflight();c=pre.c;state.status='IN_PROGRESS';state.preflight=pre.output;state.initialBalances??=await balances();persist();
  const file='/home/claude/.secrets/opensquadron/project-wallet.json';rig=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file,'utf8'))));if(!rig.publicKey.equals(RIG))throw new Error('Rig key public address mismatch');
  if(state.pending)await completePending(await confirm(state.pending.signature));
  if(mode==='preflight'){await price();state.lastPreflightAt=new Date().toISOString();persist();}
  else{
    if(!state.steps['create-rj']){const existing=await verified([ms]);if(existing.accounts[0])throw new Error('RJ PDA already exists without a creation receipt');
      await send('create-rj',[squads.instructions.multisigCreateV2({treasury:pre.treasury,creator:RIG,multisigPda:ms,configAuthority:null,threshold:1,members:[{key:RIG,permissions:squads.types.Permissions.all()}],timeLock:0,createKey:RIG,rentCollector:RIG,memo:'OpenSquadron G-J1 RJ'})],10000000n+BigInt(pre.output.config.creationFeeLamports));}
    state.rjCreationCostLamports=state.steps['create-rj'].attributedRigDebit.lamports;persist();
    const rents=pre.output.rents;const needed=BigInt(rents['0'])+BigInt(rents[pre.output.localRent.positionBytes])+BigInt(rents[pre.output.localRent.requestBytes])+BigInt(rents['165']);state.vaultFundingLamports=String(needed);persist();
    if(mode==='run'){
      await send('fund-rj',[createAssociatedTokenAccountIdempotentInstruction(RIG,ata(vault),vault,USDC),SystemProgram.transfer({fromPubkey:RIG,toPubkey:vault,lamports:needed}),createTransferInstruction(ata(RIG),ata(vault),RIG,11000000n)],needed+BigInt(rents['165'])+10000n,11000000n,SystemProgram.programId.toBase58());
      const bad=await request('unfillable',{unfillable:true});if(bad.status!=='REFUNDED')throw new Error('Unfillable request unexpectedly filled');
      const opened=await request('open');if(opened.status==='REFUNDED'){const retry=await request('open-wide',{wide:true});if(retry.status!=='FILLED')throw new Error('TWO_REFUNDS: stop');}
      const closed=await request('close',{close:true});if(closed.status==='REFUNDED'){const retry=await request('close-wide',{close:true,wide:true});if(retry.status!=='FILLED')throw new Error('TWO_REFUNDS: close failed');}
    } else if(mode!=='cleanup')throw new Error('Unknown mode');
    await sweep();state.status='PASS';delete state.failure;persist();publish();
  }
}catch(error){state.status='FAIL';state.failure={message:error.message,at:new Date().toISOString()};persist();if(c){try{state.currentBalances=await balances();state.currentPosition=await position();persist();}catch{}}publish();console.error(error.stack);process.exitCode=1;}
finally{if(locked)rmdirSync(`${ROOT}/.run-lock`);}
