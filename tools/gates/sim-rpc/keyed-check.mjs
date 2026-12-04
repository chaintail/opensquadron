import { AddressLookupTableAccount } from '@solana/web3.js';
import {
  ALT_DEST_ADDRESS,
  ALT_DEST_INDEX,
  ALT_SYSTEM_PROGRAM_INDEX,
  ENDPOINTS,
  FROZEN_ALT,
  R1_VAULT,
  TRANSFER_LAMPORTS,
  buildCaseA,
  buildCaseB,
  formatDiffCheck,
  nativeInteger,
} from './core.mjs';
import { rpc, rpcRaw, save } from './rpc.mjs';

const endpoint = process.env.PLAN_RPC_URL ?? process.env.HELIUS_RPC_URL ?? '';
if (!endpoint) {
  console.error('Set PLAN_RPC_URL or HELIUS_RPC_URL in the environment to run keyed-endpoint simulation checks.');
  process.exit(2);
}

const origin = new URL(endpoint).origin;
const altRes = await rpc(endpoint, 'getAccountInfo', [
  FROZEN_ALT.toBase58(),
  { encoding: 'base64', commitment: 'finalized' },
]);
if (!altRes.value) throw new Error('Frozen ALT unavailable on keyed endpoint');
const altState = AddressLookupTableAccount.deserialize(Buffer.from(altRes.value.data[0], 'base64'));
const alt = new AddressLookupTableAccount({ key: FROZEN_ALT, state: altState });

async function runOne(txB64, recipient) {
  const addrs = [R1_VAULT.toBase58(), recipient];
  const pre = await rpc(endpoint, 'getMultipleAccounts', [addrs, { encoding: 'base64', commitment: 'confirmed' }]);
  const sim = await rpc(endpoint, 'simulateTransaction', [
    txB64,
    {
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: addrs },
    },
  ]);
  const post = await rpc(endpoint, 'getMultipleAccounts', [addrs, { encoding: 'base64', commitment: 'confirmed' }]);
  const preVault = pre.value[0] ? String(nativeInteger(pre.value[0].lamports)) : '0';
  const preDest = pre.value[1] ? String(nativeInteger(pre.value[1].lamports)) : '0';
  const simVault = sim.value.accounts?.[0] ? String(nativeInteger(sim.value.accounts[0].lamports)) : '0';
  const simDest = sim.value.accounts?.[1] ? String(nativeInteger(sim.value.accounts[1].lamports)) : '0';
  return {
    err: sim.value.err,
    unitsConsumed: sim.value.unitsConsumed ?? null,
    baselineSlot: pre.context.slot,
    simSlot: sim.context.slot,
    postBaselineSlot: post.context.slot,
    diff: formatDiffCheck({
      beforeVault: preVault,
      afterVault: simVault,
      beforeDest: preDest,
      afterDest: simDest,
      amount: TRANSFER_LAMPORTS,
    }),
  };
}

const caseA = buildCaseA();
const caseB = buildCaseB({
  lookupTable: alt,
  programIndex: ALT_SYSTEM_PROGRAM_INDEX,
  destIndex: ALT_DEST_INDEX,
});
const resA = await runOne(caseA.envelopeB64, caseA.recipient);
const rawB = await rpcRaw(endpoint, 'simulateTransaction', [
  caseB.rawUnhoistedB64,
  { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' },
]);
const resB = await runOne(caseB.hoistedB64, caseB.recipient);

const report = {
  endpointOrigin: origin,
  publicReferenceEndpoints: ENDPOINTS,
  checkedAt: new Date().toISOString(),
  caseA: resA,
  caseBControlRejected: Boolean(rawB.error || rawB.result?.value?.err),
  caseBHoisted: resB,
  note: 'Only the URL origin (never query parameters or credentials) is recorded. Case (c) requires an approved time-locked proposal.',
  altDestination: ALT_DEST_ADDRESS.toBase58(),
};
const outPath = 'tools/gates/sim-rpc/receipts/keyed-check.json';
save(outPath, report);
const pass = resA.err === null && resA.diff.exactMatch && resB.err === null && resB.diff.exactMatch && report.caseBControlRejected;
console.log(`${pass ? 'PASS' : 'FAIL'} keyed-check origin=${origin} receipt=${outPath}`);
if (!pass) process.exitCode = 1;
