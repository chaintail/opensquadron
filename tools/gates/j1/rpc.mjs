import { writeFileSync, renameSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { ENDPOINTS, assertSame, stringify, hash, nativeInteger } from './core.mjs';
export { pause };
export function save(path,value) {const bytes=stringify(value);writeFileSync(`${path}.new`,bytes,{mode:0o600});renameSync(`${path}.new`,path);return hash(bytes);}
export async function rpc(endpoint,method,params=[]) {
  for(let attempt=0;attempt<6;attempt++) {
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(25000)});
    if(response.status===429) {await pause(Math.min(30000,1000*2**attempt));continue;}
    if(!response.ok)throw new Error(`RPC HTTP ${response.status} ${method} ${endpoint}`);
    const data=await response.json(); if(data.error)throw new Error(`RPC ${method}: ${JSON.stringify(data.error)}`);return data.result;
  } throw new Error(`RPC rate limit ${method}`);
}
export async function verified(addresses) {
  const responses=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getMultipleAccounts',[addresses.map(String),{encoding:'base64',commitment:'finalized'}])));
  const normalized=responses.map(r=>r.value.map(a=>a?{owner:a.owner,lamports:String(nativeInteger(a.lamports)),executable:a.executable,data:a.data[0]}:null));
  assertSame(normalized[0],normalized[1]);
  return {accounts:normalized[0],slots:responses.map(r=>r.context.slot),endpoints:ENDPOINTS};
}
export async function finalizedTransaction(signature) {
  const result=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getTransaction',[signature,{commitment:'finalized',maxSupportedTransactionVersion:0,encoding:'json'}])));
  if(!result[0]||!result[1])return null;
  assertSame(result[0],result[1]);return result[0];
}
