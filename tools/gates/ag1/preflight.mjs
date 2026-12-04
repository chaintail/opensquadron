import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import {
  RIG, TEST_AGENT, R2_MULTISIG, R2_VAULT, R2_USDC_ATA, ENDPOINTS,
  RIG_SOL_CAP, usdcAta, tokenAccountAmount, assertR2Multisig, nativeInteger,
} from './core.mjs';
import { verified, verifiedRent, save } from './rpc.mjs';

export async function preflight() {
  mkdirSync('tools/gates/ag1/receipts', { recursive: true });
  const rigDoc = JSON.parse(readFileSync('proof/rig.json', 'utf8'));
  const keysDoc = JSON.parse(readFileSync('proof/rig-keys.json', 'utf8'));
  const r2Spec = rigDoc.squadrons.find(s => s.name === 'R2');
  assert(r2Spec, 'R2 missing from proof/rig.json');
  assert.equal(r2Spec.multisig, R2_MULTISIG.toBase58(), 'R2 multisig mismatch with proof/rig.json');
  assert.equal(r2Spec.vault, R2_VAULT.toBase58(), 'R2 vault mismatch with proof/rig.json');
  assert.equal(r2Spec.usdcTokenAccount, R2_USDC_ATA.toBase58(), 'R2 USDC ATA mismatch with proof/rig.json');
  assert.equal(keysDoc.keys.find(k => k.role === 'rig')?.address, RIG.toBase58(), 'rig address mismatch');
  assert.equal(keysDoc.keys.find(k => k.role === 'test-agent')?.address, TEST_AGENT.toBase58(), 'test-agent address mismatch');

  const localModel = JSON.parse(readFileSync('tools/gates/ag1/receipts/local-model.json', 'utf8'));
  const read = await verified([R2_MULTISIG, R2_VAULT, R2_USDC_ATA, RIG, usdcAta(RIG), TEST_AGENT]);
  const [msAcc, vaultAcc, r2UsdcAcc, rigAcc, rigUsdcAcc, agentAcc] = read.accounts;
  const r2 = assertR2Multisig(msAcc);
  assert(rigAcc, 'Rig account is absent');
  assert(agentAcc, 'Test agent account is absent');
  assert(nativeInteger(rigAcc.lamports) >= RIG_SOL_CAP, 'Rig SOL balance below task spending cap');
  assert(nativeInteger(agentAcc.lamports) >= 8_000_000n, 'Test agent SOL balance below minimum float for G-AG1');

  const rents = {};
  for (const size of [...new Set([localModel.vaultTransactionBytes, localModel.proposalBytes, localModel.sweepTransactionBytes])]) {
    rents[size] = await verifiedRent(size);
  }

  const output = {
    instrument: 'Two independent finalized public RPCs, exact account bytes',
    endpoints: ENDPOINTS,
    slots: read.slots,
    r2,
    balances: {
      rigLamports: rigAcc.lamports,
      rigUsdcRaw: tokenAccountAmount(rigUsdcAcc).toString(),
      testAgentLamports: agentAcc.lamports,
      r2VaultLamports: vaultAcc?.lamports ?? '0',
      r2VaultUsdcRaw: tokenAccountAmount(r2UsdcAcc).toString(),
    },
    rents,
    localModel,
    checkedAt: new Date().toISOString(),
  };
  save('tools/gates/ag1/receipts/preflight.json', output);
  return output;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = await preflight();
  console.log(JSON.stringify({ status: 'PASS', r2Index: out.r2.transactionIndex, balances: out.balances, rents: out.rents }, null, 2));
}
