/** Recompute integer expectations by executing a pinned local reference checkout; no RPC or signing. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import anchor from '@coral-xyz/anchor'; const {BN}=anchor;

import { decodeCustody } from '../accounts.ts';
const root = new URL('../', import.meta.url).pathname;
const reference = process.argv[2];
const commit = '630cfd72cad499f45453a53383d7ac6d3e09e022';
if (!reference || execFileSync('git', ['-C', reference, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== commit)
  throw new Error(`Pass a checkout of the reference repository at ${commit}`);
const originalPins = JSON.parse(fs.readFileSync(root+'fixtures/formulas.json', 'utf8')).sourceFiles;
for (const [file, hash] of Object.entries(originalPins)) {
  const actual = createHash('sha256').update(fs.readFileSync(reference+'/src/examples/'+file)).digest('hex');
  if (actual !== hash) throw new Error(`Reference source mismatch: ${file}`);
}
const require = createRequire(import.meta.url);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ven01-reference-'));

const shim=`import {BN} from '@coral-xyz/anchor';
export const BPS_POWER=new BN('10000'),DBPS_POWER=new BN('100000'),DEBT_POWER=new BN('1000000000'),RATE_POWER=DEBT_POWER,USDC_DECIMALS=6;
export const JUPITER_PERPETUALS_PROGRAM={account:{position:{fetch:async()=>globalThis.fixture.position},custody:{fetch:async(key)=>globalThis.fixture[key]}}};`;
await build({stdin:{contents:`export * from '${reference}/src/examples/get-borrow-fee-and-funding-rate.ts';export * from '${reference}/src/examples/get-position-pnl.ts';export * from '${reference}/src/examples/get-liquidation-price.ts';export * from '${reference}/src/examples/get-price-impact-fee.ts';`,resolveDir:process.cwd()},outfile:path.join(temp, 'oracle.cjs'),bundle:true,platform:'node',format:'cjs',packages:'external',plugins:[{name:'isolate',setup(b){b.onResolve({filter:/^@coral-xyz\/anchor$/}, () => ({path: require.resolve('@coral-xyz/anchor'), external: true}));b.onResolve({filter:/\.\.\/constants$/},()=>({path:'constants',namespace:'oracle'}));b.onResolve({filter:/\.\.\/utils$/},()=>({path:'utils',namespace:'oracle'}));b.onLoad({filter:/.*/,namespace:'oracle'},a=>({contents:a.path==='constants'?shim:`import {BN} from '@coral-xyz/anchor';export const divCeil=(a,b)=>{const {div,mod}=a.divmod(b);return mod.isZero()?div:div.addn(1)};export const BNToUSDRepresentation=(x)=>x.toString();`,loader:'ts',resolveDir:process.cwd()}));}}]});

const oracle = require(path.join(temp, 'oracle.cjs'));
const s=JSON.parse(fs.readFileSync(root+'fixtures/mainnet.json'));
const base=decodeCustody(s.accounts[s.custodies[0]]);
const bn=v=>typeof v==='bigint'?new BN(String(v)):Array.isArray(v)?v.map(bn):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,v])=>[k,bn(v)])):v;
const vectors=[];
for(const side of ['long','short'])for(const collateral of ['1000000000','1000000']){
 const position={custody:'market',collateralCustody:'collateral',side:{[side]:{}},price:new BN('90000000'),sizeUsd:new BN('5000000000'),collateralUsd:new BN(collateral),cumulativeInterestSnapshot:new BN('1000000000')};
 const market=bn({...base,fundingRateState:{...base.fundingRateState,cumulativeInterestRate:1000012345n},pricing:{...base.pricing,maxLeverage:5000000n,tradeImpactFeeScalar:1000000000000n}});
 globalThis.fixture={position,market,collateral:market};
 const saved=console.log;let result;console.log=(...args)=>{result=args[1]};
 await oracle.getPositionPnl('position');const pnl=result;
 await oracle.getLiquidationPrice('position');const liquidation=result; console.log=saved;
 vectors.push({kind:'position',side,collateral,pnl,liquidation});
}
for(const model of ['linear','jump-low','jump-high','debt','zero-owned']){
 const c={...base,assets:{...base.assets,owned:model==='zero-owned'?0n:1000000000n,locked:model==='jump-high'?900000000n:400000000n},
  debt:model==='debt'?100000000000000000n:0n,borrowLendInterestsAccured:0n,
  fundingRateState:{cumulativeInterestRate:1000000000n,lastUpdate:1000n,hourlyFundingDbps:model==='linear'?100n:0n},
  jumpRateState:{minRateBps:100n,maxRateBps:1000n,targetRateBps:500n,targetUtilizationRate:800000000n}};
 const market=bn(c),position={custody:'market',sizeUsd:new BN('5000000000'),cumulativeInterestSnapshot:new BN('1000000000')};globalThis.fixture={position,market};
 const hourly=oracle.getHourlyBorrowRate(market).toString(),cumulative=oracle.getCumulativeInterest(market,new BN(4600)).toString();
 const saved=console.log;let fee;console.log=(...args)=>{fee=args[1]};await oracle.getBorrowFee('position',new BN(4600));console.log=saved;
 vectors.push({kind:'borrow',model,hourly,cumulative,fee});
}
const files=['get-position-pnl.ts','get-liquidation-price.ts','get-borrow-fee-and-funding-rate.ts','get-price-impact-fee.ts'];
const sourceFiles=Object.fromEntries(files.map(f=>[f,createHash('sha256').update(fs.readFileSync(reference+'/src/examples/'+f)).digest('hex')]));
fs.writeFileSync(root+'fixtures/formulas.json',JSON.stringify({source:'https://github.com/julianfssen/jupiter-perps-anchor-idl-parsing',commit:'630cfd72cad499f45453a53383d7ac6d3e09e022',method:'Execute unmodified upstream equations with only RPC fetch and console formatting replaced. Raw BN results, not display-rounded values.',sourceFiles,vectors},null,2)+'\n');
console.log('vectors='+vectors.length);

fs.rmSync(temp, { recursive: true });
const fixtureFiles = ['mainnet.json', 'onchain-idl.json', 'doves-idl.json', 'formulas.json'];
fs.writeFileSync(root+'fixtures/integrity.json', JSON.stringify(Object.fromEntries(fixtureFiles.map(file => [file, createHash('sha256').update(fs.readFileSync(root+'fixtures/'+file)).digest('hex')])), null, 2)+'\n');
