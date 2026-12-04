import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import anchor from '@coral-xyz/anchor';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { JUPITER_PROGRAM_ID, JUPITER_POOL, JUPITER_CUSTODIES, JUPITER_IDL } from '@opensquadron/venue-jupiter';
export const RIG = new PublicKey('J7Cr5aBJ91sYx9HsBVP9omHdeWw5DmjaGixzrQj9fQcY');
export const PROGRAM = new PublicKey(JUPITER_PROGRAM_ID), POOL = new PublicKey(JUPITER_POOL);
export const IDL = new PublicKey(JUPITER_IDL), SOL = new PublicKey(JUPITER_CUSTODIES.SOL), COLLATERAL = new PublicKey(JUPITER_CUSTODIES.USDC);
export const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const ENDPOINTS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
export const SOL_CAP = 120000000n, USDC_CAP = 12000000n;
export const hash = b => createHash('sha256').update(b).digest('hex');
export const stringify = x => JSON.stringify(x, (_,v) => typeof v === 'bigint' ? String(v) : v, 2)+'\n';
export const u64 = n => { const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
export function nativeInteger(n) { if (!Number.isSafeInteger(n)) throw new Error('Unsafe native integer'); return BigInt(n); }
export const discriminator = (space,name) => createHash('sha256').update(`${space}:${name}`).digest().subarray(0,8);
export function checkCap(spent, next) {
  if (BigInt(next.sol)<0n || BigInt(next.usdc)<0n) throw new Error('Negative next-send bound');
  if (BigInt(spent.sol)+BigInt(next.sol)>SOL_CAP || BigInt(spent.usdc)+BigInt(next.usdc)>USDC_CAP) throw new Error('SPENDING_CAP');
}
export function assertSame(a,b) { if (stringify(a)!==stringify(b)) throw new Error('ENDPOINT_MISMATCH: Stop'); }
function modern(x) {
  if(x==='publicKey') return 'pubkey';
  if(Array.isArray(x)) return x.map(modern);
  if(x && typeof x==='object') return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,k==='defined'&&typeof v==='string'?{name:v}:modern(v)]));
  return x;
}
export function coders(data) {
  const old=JSON.parse(inflateSync(data.subarray(44,44+data.readUInt32LE(40))).toString());
  const idl={address:PROGRAM.toBase58(),metadata:{name:'perpetuals',version:'1',spec:'0.1.0'},
    instructions:old.instructions.map(i=>({...modern(i),discriminator:[...discriminator('global',i.name.replace(/[A-Z]/g,v=>`_${v.toLowerCase()}`))]})),
    accounts:old.accounts.map(a=>({name:a.name,discriminator:[...discriminator('account',a.name)]})),types:modern([...old.types,...old.accounts])};
  return { old, accounts:new anchor.BorshAccountsCoder(idl), instructions:new anchor.BorshInstructionCoder(idl) };
}
export const positionPda = vault => PublicKey.findProgramAddressSync([Buffer.from('position'),vault.toBuffer(),POOL.toBuffer(),SOL.toBuffer(),COLLATERAL.toBuffer(),Buffer.from([2])],PROGRAM)[0];
export const requestPda = (position,index,increase) => PublicKey.findProgramAddressSync([Buffer.from('position_request'),position.toBuffer(),u64(index),Buffer.from([increase?1:2])],PROGRAM)[0];
export const ata = owner => getAssociatedTokenAddressSync(USDC,owner,true);
export function jupiterInstruction(c,name,addresses,params) {
  const definition=c.old.instructions.find(i=>i.name===name);
  if(!definition) throw new Error(`Missing IDL instruction ${name}`);
  const keys=definition.accounts.map(a=>{const key=addresses[a.name]??(a.isOptional?PROGRAM:null);if(!key)throw new Error(`Missing ${a.name}`);return {pubkey:key,isSigner:!!a.isSigner,isWritable:!!a.isMut};});
  return new TransactionInstruction({programId:PROGRAM,keys,data:c.instructions.encode(name,params?{params}: {})});
}
export function requestInstruction(c,vault,index,{close=false,price,collateral=10000000n}) {
  const position=positionPda(vault),request=requestPda(position,index,!close);
  const params=close?{collateralUsdDelta:new anchor.BN('0'),sizeUsdDelta:new anchor.BN('0'),priceSlippage:new anchor.BN(String(price)),jupiterMinimumOut:null,entirePosition:true,counter:new anchor.BN(String(index))}
    :{sizeUsdDelta:new anchor.BN('11000000'),collateralTokenDelta:new anchor.BN(String(collateral)),side:{Short:{}},priceSlippage:new anchor.BN(String(price)),jupiterMinimumOut:null,counter:new anchor.BN(String(index))};
  const addresses={owner:vault,fundingAccount:ata(vault),receivingAccount:ata(vault),perpetuals:PublicKey.findProgramAddressSync([Buffer.from('perpetuals')],PROGRAM)[0],pool:POOL,position,positionRequest:request,positionRequestAta:ata(request),custody:SOL,collateralCustody:COLLATERAL,inputMint:USDC,desiredMint:USDC,tokenProgram:TOKEN_PROGRAM_ID,associatedTokenProgram:ASSOCIATED_TOKEN_PROGRAM_ID,systemProgram:SystemProgram.programId,eventAuthority:PublicKey.findProgramAddressSync([Buffer.from('__event_authority')],PROGRAM)[0],program:PROGRAM};
  return {request, instruction:jupiterInstruction(c,close?'createDecreasePositionMarketRequest':'createIncreasePositionMarketRequest',addresses,params)};
}
export function transactionKeys(tx) {
  return [...tx.transaction.message.accountKeys,...(tx.meta.loadedAddresses?.writable??[]),...(tx.meta.loadedAddresses?.readonly??[])];
}
export function keeperInstructions(tx,request,c) {
  if(tx.meta.err) return [];
  const keys=transactionKeys(tx), instructions=[...tx.transaction.message.instructions,...(tx.meta.innerInstructions??[]).flatMap(i=>i.instructions)];
  // getTransaction encoding=json uses base58 data; the caller decodes before this function.
  return instructions.filter(i=>keys[i.programIdIndex]===PROGRAM.toBase58() && i.accounts.some(n=>keys[n]===request)).map(i=>{
    const decoded=c.instructions.decode(i.bytes);
    return decoded?{name:decoded.name,accounts:i.accounts.map(n=>keys[n])}:null;
  }).filter(Boolean);
}
