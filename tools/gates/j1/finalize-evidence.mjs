// Read-only chain enrichment of an already completed run. This never loads a key.
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { hash, ata } from './core.mjs';
import { verified, save } from './rpc.mjs';
const state=JSON.parse(readFileSync('tools/gates/j1/state.json','utf8'));
if(state.status!=='PASS'||state.pending)throw new Error('Live run must already be complete');
for(const r of Object.values(state.requests)){
  r.keeperTransactions=r.keeperTransactions.map(k=>({...k,instructions:k.instructions.filter(i=>['increasePosition4','decreasePosition4'].includes(i.name)||/^closePositionRequest/.test(i.name))})).filter(k=>k.instructions.length);
  r.delayInstrument='Difference of finalized blockTime values, one-second resolution; observedDelayMs includes finality and polling';
}
const addresses=[new PublicKey(state.multisig),new PublicKey(state.vault),ata(new PublicKey(state.vault)),new PublicKey(state.position)];
const read=await verified(addresses);
state.remainingAccounts=read.accounts.map((a,i)=>({address:addresses[i].toBase58(),role:['RJ multisig','vault rent floor','empty vault USDC ATA','closed Position'][i],lamports:a?.lamports??'0',dataBytes:a?Buffer.from(a.data,'base64').length:0,programOwner:a?.owner??null}));
state.evidenceUpdatedAt=new Date().toISOString();
save('tools/gates/j1/state.json',state);
const previous=JSON.parse(readFileSync('proof/gates/j1.json','utf8'));
const proof={...previous,...state,stateReceipt:{path:'tools/gates/j1/state.json',sha256:hash(readFileSync('tools/gates/j1/state.json'))}};
save('proof/gates/j1.json',proof);
