// Writes proof/gates/x1a.json from tools/gates/x1a/state.json and a fresh two-endpoint read of the trader account.
//   node tools/gates/x1a/publish.mjs
import { readFileSync } from 'node:fs';
import { RIG, VAULT, ETERNAL, TRADER_PDA, verified, save, load, hash } from './lib.mjs';

const STATE = 'tools/gates/x1a/state.json', PROOF = 'proof/gates/x1a.json';
const sdk = await import(new URL('./sdk/node_modules/@ellipsis-labs/rise/dist/index.js', import.meta.url).href);
const s = load(STATE, null);
if (!s) throw new Error('no state');
const v = await verified([TRADER_PDA]);
const a = v.accounts[0];
const t = a ? sdk.decodeTrader(Buffer.from(a.data, 'base64')) : null;
const reg = s.steps.register ?? null;
const http = s.http.map(({ receipt, bodySha256, ...h }) => ({ ...h, receipt: receipt.path, receiptSha256: receipt.sha256 }));
const proof = {
  format: 'opensquadron-gate-x1a-v1',
  gate: 'G-X1a',
  question: 'Will Phoenix onboard a Squads vault PDA as trader authority on mainnet?',
  status: s.status,
  answer: s.status === 'PASS'
    ? 'Yes. Phoenix\'s builder onboarding API built and co-signed the registration for the R1 vault (an off-curve PDA), with the rig key as fee payer, and submitted it. The trader account exists on mainnet with the vault as authority and position authority, and trading capabilities enabled.'
    : 'No trader account with the vault as authority exists; see refusal.',
  network: 'mainnet-beta',
  endpoints: v.endpoints,
  rig: RIG.toBase58(),
  multisig: s.multisig,
  vault: VAULT.toBase58(),
  vaultIsOnCurve: false,
  api: { base: 'https://perp-api.phoenix.trade', flow: 'POST /v1/exchange/build-register-ixs, then POST /v1/exchange/send-register-ixs with the fee payer\'s partially signed v0 transaction; Phoenix adds the onboarder signature, simulates and submits', maxPositionsRequested: 32, calls: http },
  refusal: s.refusal ?? null,
  refusals: s.refusal ? [s.refusal] : [],
  registration: reg && {
    signature: reg.signature, programId: ETERNAL.toBase58(), signer: RIG.toBase58(), expectedError: null,
    slot: reg.slot, blockTime: reg.blockTime, signers: reg.signers, onboarder: s.builtInstructions?.response?.traderOnboarder ?? null,
    instructions: ['Eternal RegisterTrader (payer = rig key, authority = vault, read-only, not a signer)', 'Eternal SetTraderCapabilitiesDelegated (signer = Phoenix onboarder)'],
    feeLamports: reg.feeLamports, unitsConsumed: reg.unitsConsumed, cpiDepth: reg.cpiDepth, accountCount: reg.accountCount, transactionBytes: reg.transactionBytes,
    rigDebit: reg.rigDebit, transactionReceipt: reg.transaction.path, transactionReceiptSha256: reg.transaction.sha256,
  },
  traderAccount: a && {
    address: TRADER_PDA.toBase58(), seeds: '[trader, vault, [0, 0]]', owner: a.owner, ownerIsEternal: a.owner === ETERNAL.toBase58(),
    lamports: a.lamports, bytes: Buffer.from(a.data, 'base64').length, authority: String(t.authority), positionAuthority: String(t.positionAuthority), fundingKey: String(t.fundingKey),
    authorityIsVault: String(t.authority) === VAULT.toBase58(), maxPositions: t.maxPositions, capabilityFlags: t.state.flags, quoteLotCollateral: String(t.state.quoteLotCollateral),
    dataSha256: hash(Buffer.from(a.data, 'base64')), readAtSlots: v.slots,
  },
  usHostedMarketListFetch: {
    done: false,
    reason: 'No US-hosted machine was reachable without setup. The one candidate, run-box, reported country AT from https://ipinfo.io/country on 2026-12-04; nothing was set up to get a US address.',
    stillOpen: 'Reachability of the Phoenix market list from a US address is unchecked; a fetch from a US-hosted runner settles it.',
  },
  spent: s.spent,
  rigBalances: { before: s.initialBalances, after: s.finalBalances, note: 'Another job spends from the rig key at the same time; this gate\'s outflow is the sum of its own transactions\' rig debits (spent).' },
  leftOnChain: [{ address: TRADER_PDA.toBase58(), what: 'Phoenix trader account of the R1 vault (authority = vault), kept for G-X1b and VEN-07b', lamports: a?.lamports ?? '0' }],
  stateReceipt: { path: STATE, sha256: hash(readFileSync(STATE)) },
  runAt: { started: s.startedAt, finished: s.finishedAt },
};
save(PROOF, proof);
console.log(`wrote ${PROOF}: ${proof.status}`);
