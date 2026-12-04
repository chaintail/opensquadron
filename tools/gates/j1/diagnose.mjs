import { rpc,save } from './rpc.mjs';import { SOL,COLLATERAL,POOL,IDL,ENDPOINTS,coders,hash } from './core.mjs';
const endpoints=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getMultipleAccounts',[[String(SOL),String(COLLATERAL),String(POOL),String(IDL)],{encoding:'base64',commitment:'finalized'}])));
const c=coders(Buffer.from(endpoints[0].value[3].data[0],'base64'));
const views=endpoints.map(r=>({slot:r.context.slot,rows:r.value.slice(0,3).map((a,i)=>{const d=c.accounts.decode(i===2?'Pool':'Custody',Buffer.from(a.data[0],'base64'));return {hash:hash(Buffer.from(a.data[0],'base64')),decision:i===2?{lifetime:d.maxRequestExecutionSec.toString()}:{permissions:d.permissions,oracle:d.dovesAgOracle.toBase58()}};})}));
save('tools/gates/j1/receipts/diagnosis.json',{views,stableDecisionFields:JSON.stringify(views[0].rows.map(a=>a.decision))===JSON.stringify(views[1].rows.map(a=>a.decision)),instrument:'Same frozen getMultipleAccounts driver, both finalized endpoints'});
