// Writes proof/gates/x1b.json from tools/gates/x1b/state.json and a fresh two-endpoint read of what is left.
//   node tools/gates/x1b/publish.mjs
import { readFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import * as squads from '@sqds/multisig';
import { RIG, R1, VAULT, USDC, ETERNAL, TRADER_PDA, verified, save, load, hash, ata, tokenAmount } from '../x1a/lib.mjs';

const STATE = 'tools/gates/x1b/state.json', PROOF = 'proof/gates/x1b.json';
const s = load(STATE, null), x1a = load('tools/gates/x1a/state.json', null);
if (!s) throw new Error('no state');
const sdk = await import(new URL('../x1a/sdk/node_modules/@ellipsis-labs/rise/dist/index.js', import.meta.url).href);
const sig = (step) => { const r = s.steps[step]; return r ? { signature: r.signature, programId: r.programId, signer: r.signer, expectedError: null, slot: r.slot, feeLamports: r.feeLamports, unitsConsumed: r.unitsConsumed, cpiDepth: r.cpiDepth, accountCount: r.accountCount, transactionBytes: r.transactionBytes, rigDebit: r.rigDebit, receipt: r.transaction.path, receiptSha256: r.transaction.sha256 } : null; };
const names = {
  deposit: ['EmberDeposit 5 USDC (USDC -> Phoenix token)', 'DepositFunds 5,000,000'],
  open: ['PlaceMarketOrder SOL ask, 1 base lot (0.01 SOL), IOC', 'System transfer: vault -> rig key, Squads rent reclaimed from the deposit proposal'],
  close: ['PlaceMarketOrder SOL bid, 1 base lot, ReduceOnly', 'System transfer: vault -> rig key, Squads rent reclaimed from the open proposal'],
  withdraw: ['SPL approve (vault Phoenix-token account -> Ember state)', 'WithdrawFunds (exact collateral)', 'EmberWithdraw (Phoenix token -> USDC)', 'System transfer: vault -> rig key, Squads rent reclaimed from the close proposal'],
  sweep: ['SPL transfer: all vault USDC -> rig key', 'SPL close: vault Phoenix-token account -> rig key', 'System transfer: vault -> rig key, Squads rent reclaimed from the withdraw proposal'],
};
const vts = Object.fromEntries(Object.entries(s.vaultTransactions).map(([label, v]) => [label, {
  transactionIndex: v.index, innerInstructions: names[label], innerMessageBytes: v.innerMessageBytes,
  prepare: sig(`${label}-prepare`), execute: sig(`${label}-execute`), reclaim: sig(`reclaim-${label}`), executeLogs: s.innerLogs?.[label] ?? null,
}]));
const obs = (k) => { const o = s.observations[k]; return o && { slots: o.slots, collateralQuoteLots: o.trader.collateral, solBaseLots: o.trader.solBaseLots, solVirtualQuoteLots: o.trader.solVirtualQuoteLots, positions: o.trader.positions, vaultLamports: o.vaultLamports, vaultUsdc: o.vaultUsdc, vaultPhoenixToken: o.vaultPhoenixToken, traderSha256: o.trader.dataSha256 }; };

// What is left: trader account, vault, vault token accounts, Squads accounts of the five vault transactions.
const txPdas = Object.values(s.vaultTransactions).flatMap((v) => [squads.getTransactionPda({ multisigPda: R1, index: BigInt(v.index) })[0], squads.getProposalPda({ multisigPda: R1, transactionIndex: BigInt(v.index) })[0]]);
const phx = ata(VAULT, new PublicKey(s.exchange.canonicalMint));
// publicnode serves at most 10 accounts per getMultipleAccounts call.
const left = await verified([TRADER_PDA, VAULT, ata(VAULT), phx, R1]);
const sq = (await verified(txPdas)).accounts;
const [trader, vault, vUsdc, vPhx, ms] = left.accounts;
const t = sdk.decodeTrader(Buffer.from(trader.data, 'base64'));
const executes = ['deposit', 'open', 'close', 'withdraw'].map((l) => vts[l].execute);
const proof = {
  format: 'opensquadron-gate-x1b-v1',
  gate: 'G-X1b',
  question: 'Does a Squads vault trade on Phoenix perps with real funds, deposit to withdraw?',
  status: s.status,
  answer: s.status === 'PASS' ? 'Yes. The R1 vault deposited 5 USDC, sold 0.01 SOL at market, closed it with a reduce-only buy and withdrew all collateral, each through vault_transaction_execute with the vault signing by CPI. The USDC was then swept back to the rig key through a fifth vault transaction.' : 'See error.',
  network: 'mainnet-beta', endpoints: left.endpoints, rig: RIG.toBase58(), multisig: R1.toBase58(), vault: VAULT.toBase58(), traderAccount: TRADER_PDA.toBase58(),
  exchange: s.exchange,
  fourExecuteSignatures: executes,
  fund: sig('fund'),
  vaultTransactions: vts,
  stateReads: { start: obs('start'), afterDeposit: obs('afterDeposit'), afterOpen: obs('afterOpen'), afterClose: obs('afterClose'), afterWithdraw: obs('afterWithdraw'), end: obs('end') },
  fills: {
    open: { solBaseLots: s.observations.afterOpen.trader.solBaseLots, virtualQuoteLots: s.observations.afterOpen.trader.solVirtualQuoteLots, priceUsd: '61.66', note: '1 base lot = 0.01 SOL; virtual quote 616,600 quote lots = 0.6166 USDC for 0.01 SOL' },
    close: { solBaseLots: s.observations.afterClose.trader.solBaseLots, collateralAfterClose: s.observations.afterClose.trader.collateral },
    collateralPath: [s.observations.afterDeposit.trader.collateral, s.observations.afterOpen.trader.collateral, s.observations.afterClose.trader.collateral, s.observations.afterWithdraw.trader.collateral],
    roundTripUsdcAtoms: String(BigInt(s.observations.afterClose.trader.collateral) - 5000000n),
    source: 'Trader account decoded from chain at finalized commitment on both endpoints; no Phoenix API read.',
  },
  withdraw: { ...s.observations.withdrawArithmetic, withdrawQueue: s.exchange.withdrawQueueHeader[0], note: 'The withdraw queue header lists withdrawalFee 500,000 and enqueuingFee 500,000 quote lots; WithdrawFunds delivered the full collateral (difference 0) and nothing was queued.', cooldownSlots: s.exchange.depositCooldownPeriodInSlots, delegateAfter: s.observations.afterWithdraw.vaultPhoenixDelegate },
  asVaultSimulations: Object.fromEntries(Object.entries(s.observations).filter(([k]) => k.startsWith('asVault-')).map(([k, v]) => [k, v.receipt])),
  rehearsals: s.observations.rehearsals ?? null,
  differencesFromSimulation: [
    'PlaceMarketOrder used about 130,000 compute units on the mainnet book (open, inner) against 37,000 to 41,000 on the G-X0 fixture; execute totals stayed under the 400,000 limit set.',
    'Mainnet has one global-trader-index arena and one active-trader-buffer arena, as the fixture did, so account counts matched.',
    'The trader account was registered with maxPositions 32 (1,520 bytes, 8,371,840 lamports rent) rather than the fixture\'s 128.',
    'The rig key created the vault\'s Phoenix-token account at top level (the vault held no SOL) instead of the vault paying it inside the deposit.',
    'Vault transactions after the deposit carry one System transfer returning the Squads rent reclaimed into the vault (R1\'s rent collector) to the rig key, to stay inside the spending cap.',
  ],
  spent: s.spent,
  spentBothGates: { lamports: String(BigInt(s.spent.lamports) + BigInt(x1a?.spent?.lamports ?? '0')), usdc: String(BigInt(s.spent.usdc) + BigInt(x1a?.spent?.usdc ?? '0')), cap: { lamports: '40000000', usdc: '6000000' } },
  rigBalances: { before: s.initialBalances, after: s.finalBalances, note: 'Another job spends from the rig key at the same time; this gate\'s outflow is the sum of its own transactions\' rig debits (spent).' },
  leftOnChain: {
    readAtSlots: left.slots,
    traderAccount: { address: TRADER_PDA.toBase58(), lamports: trader.lamports, owner: trader.owner, collateralQuoteLots: String(t.state.quoteLotCollateral), openPositions: t.positions.len.toString(), note: 'No position, no collateral, no open order' },
    vault: { address: VAULT.toBase58(), lamports: vault?.lamports ?? '0', note: 'Squads rent reclaimed from the sweep proposal; R1\'s rent collector is the vault' },
    vaultUsdcAccount: { address: ata(VAULT).toBase58(), usdc: String(tokenAmount(vUsdc)), lamports: vUsdc?.lamports ?? '0' },
    vaultPhoenixTokenAccount: { address: phx.toBase58(), exists: !!vPhx },
    multisig: { address: R1.toBase58(), lamports: ms.lamports },
    squadsTransactionAccountsOpen: sq.filter(Boolean).length,
  },
  stateReceipt: { path: STATE, sha256: hash(readFileSync(STATE)) },
  runAt: { started: s.startedAt, finished: s.finishedAt },
};
if (USDC.toBase58() !== 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' || ETERNAL.toBase58() !== 'EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih') throw new Error('pins');
save(PROOF, proof);
console.log(`wrote ${PROOF}: ${proof.status}; left: vault ${proof.leftOnChain.vault.lamports} lamports, trader collateral ${proof.leftOnChain.traderAccount.collateralQuoteLots}, open Squads accounts ${proof.leftOnChain.squadsTransactionAccountsOpen}`);
