import * as squads from '@sqds/multisig';
import { existsSync, readFileSync } from 'node:fs';
import { RIG, IDL, ata, coders, SOL, COLLATERAL, POOL, nativeInteger, hash } from './core.mjs';
import { verified, save, rpc } from './rpc.mjs';
import { ENDPOINTS } from './core.mjs';
export async function preflight() {
  const config=squads.getProgramConfigPda({})[0];
  const read=await verified([RIG,ata(RIG),config,IDL]);
  const [rig,token,programConfig,idl]=read.accounts;
  if(!rig||!token||!programConfig||!idl)throw new Error('Rig funding or required program account is absent');
  if(BigInt(rig.lamports)<120000000n||Buffer.from(token.data,'base64').readBigUInt64LE(64)<11000000n)throw new Error('Insufficient current rig funds');
  const parsed=squads.accounts.ProgramConfig.deserialize(Buffer.from(programConfig.data,'base64'))[0];
  const c=coders(Buffer.from(idl.data,'base64'));
  const rent=JSON.parse(readFileSync('tools/gates/j1/receipts/local-rent.json','utf8'));
  const rents={};
  for(const size of [0,165,rent.positionBytes,rent.requestBytes]) {
    const values=await Promise.all(ENDPOINTS.map(e=>rpc(e,'getMinimumBalanceForRentExemption',[size,{commitment:'finalized'}])));
    if(values[0]!==values[1])throw new Error('ENDPOINT_MISMATCH: rent');rents[size]=nativeInteger(values[0]).toString();
  }
  const output={instrument:'Two independent finalized RPCs, exact account bytes',endpoints:ENDPOINTS,slots:read.slots,rig:{lamports:rig.lamports,usdcRaw:Buffer.from(token.data,'base64').readBigUInt64LE(64).toString()},config:{address:config.toBase58(),treasury:parsed.treasury.toBase58(),creationFeeLamports:parsed.multisigCreationFee.toString()},idlSha256:hash(Buffer.from(idl.data,'base64')),rents,localRent:rent};
  save('tools/gates/j1/receipts/preflight.json',output);
  return {c,output,treasury:parsed.treasury};
}
if(import.meta.url===`file://${process.argv[1]}`)await preflight();
