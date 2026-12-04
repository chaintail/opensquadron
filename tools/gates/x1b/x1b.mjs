// G-X1b: does the R1 vault trade on Phoenix with real funds?
// Deposit 5 USDC, sell 0.01 SOL at market, reduce-only buy 0.01 SOL, withdraw with the token approval to Ember,
// each as one Squads vault transaction, then sweep the USDC back to the rig key through a vault transaction.
//   node tools/gates/x1b/x1b.mjs preflight   # chain reads and as-vault simulations only, nothing sent
//   node tools/gates/x1b/x1b.mjs run
// Run from the repository root on Node 24 after G-X1a passed.
import { mkdirSync, rmdirSync } from 'node:fs';
import { PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction, createApproveInstruction, createCloseAccountInstruction } from '@solana/spl-token';
import { ENDPOINTS, RIG, R1, VAULT, USDC, ETERNAL, TRADER_PDA, rpc, verified, save, load, loadRig, hash, ata, tokenAmount, tokenDelegate, nativeInteger, assertSame, makeSender } from '../x1a/lib.mjs';

const ROOT = 'tools/gates/x1b', STATE = `${ROOT}/state.json`, PROOF = 'proof/gates/x1b.json';
const LEDGER = ['tools/gates/x1a/state.json', STATE];
const sdk = await import(new URL('../x1a/sdk/node_modules/@ellipsis-labs/rise/dist/index.js', import.meta.url).href);
const mode = process.argv[2] ?? 'preflight';

// Mainnet identities (packages/venue-phoenix/src/pins.ts and the global configuration read below).
const GLOBAL_CONFIG = new PublicKey('2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ');
const LOG_AUTHORITY = 'GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS';
const PERP_ASSET_MAP = '2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC';
const EMBER_STATE = new PublicKey('6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz');
const SOL_MARKET = new PublicKey('71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2');
const SOL_ASSET_ID = 0;
const DEPOSIT = 5_000_000n; // 5 USDC
const LOTS = 1n; // 0.01 SOL at baseLotsDecimals 2
const SLIPPAGE_BPS = 300n; // limit price 3% through the best resting price

const state = load(STATE, { format: 'opensquadron-x1b-v1', gate: 'G-X1b', status: 'INCOMPLETE', rig: RIG.toBase58(), multisig: R1.toBase58(), vault: VAULT.toBase58(), traderPda: TRADER_PDA.toBase58(), spent: { lamports: '0', usdc: '0' }, steps: {}, transactions: [], observations: {}, startedAt: new Date().toISOString() });
const persist = () => save(STATE, state);
const json = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
let sender, ex;

// ---------------------------------------------------------------- exchange identities, from chain, both endpoints
async function exchange() {
  const emberVault = new PublicKey(await sdk.getEmberVaultAddress());
  const spline = new PublicKey(await sdk.getPhoenixSplineCollectionAddress(SOL_MARKET.toBase58()));
  // The global configuration, Ember accounts and spline change with every trade; compare the identity fields only.
  const idViews = [];
  for (const endpoint of ENDPOINTS) {
    const r = await rpc(endpoint, 'getMultipleAccounts', [[GLOBAL_CONFIG, EMBER_STATE, emberVault, spline].map(String), { encoding: 'base64', commitment: 'finalized' }]);
    const g = sdk.decodeGlobalConfiguration(Buffer.from(r.value[0].data[0], 'base64'));
    idViews.push({ slot: r.context.slot, owners: r.value.map((a) => a?.owner ?? null), canonicalTokenMintKey: String(g.canonicalTokenMintKey), globalVaultKey: String(g.globalVaultKey), withdrawQueueKey: String(g.withdrawQueueKey), globalTraderIndexHeaderKey: String(g.globalTraderIndexHeaderKey), activeTraderBufferHeaderKey: String(g.activeTraderBufferHeaderKey), perpAssetMapKey: String(g.perpAssetMapKey), depositCooldownPeriodInSlots: String(g.depositCooldownPeriodInSlots), exchangeStatus: g.exchangeStatus });
  }
  assertSame(idViews.map(({ slot, ...x }) => x)[0], idViews.map(({ slot, ...x }) => x)[1], 'exchange identity fields');
  const v = { slots: idViews.map((x) => x.slot), accounts: idViews[0].owners.map((owner) => (owner ? { owner } : null)) };
  const gc = idViews[0];
  if (v.accounts[0].owner !== ETERNAL.toBase58() || v.accounts[1].owner !== 'EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy' || v.accounts[2]?.owner !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' || v.accounts[3]?.owner !== ETERNAL.toBase58()) throw new Error('STOP: exchange account owners differ from the pins');
  if (String(gc.perpAssetMapKey) !== PERP_ASSET_MAP) throw new Error('STOP: perp asset map differs from the pin');
  const e = { canonicalMint: String(gc.canonicalTokenMintKey), globalVault: String(gc.globalVaultKey), withdrawQueue: String(gc.withdrawQueueKey), gti: [String(gc.globalTraderIndexHeaderKey)], atb: [String(gc.activeTraderBufferHeaderKey)], emberVault: emberVault.toBase58(), spline: spline.toBase58(), depositCooldownPeriodInSlots: String(gc.depositCooldownPeriodInSlots), exchangeStatus: gc.exchangeStatus, slots: v.slots };
  // Arena headers: one GTI and one ATB arena on mainnet when this gate was written; more arenas would add accounts.
  // These accounts change every slot: compare owners and the fee and throttle parameters, not the bytes.
  const arenaViews = [];
  for (const endpoint of ENDPOINTS) {
    const r = await rpc(endpoint, 'getMultipleAccounts', [[e.gti[0], e.atb[0], e.withdrawQueue], { encoding: 'base64', commitment: 'finalized', dataSlice: { offset: 0, length: 512 } }]);
    if (r.value.some((a) => !a || a.owner !== ETERNAL.toBase58())) throw new Error('STOP: arena or withdraw queue owner');
    const wq = json(sdk.decodeWithdrawQueueHeader(Buffer.from(r.value[2].data[0], 'base64')));
    arenaViews.push({ slot: r.context.slot, withdrawalFee: wq.withdrawalFee, enqueuingFee: wq.enqueuingFee, maxBudget: wq.withdrawThrottle.maxBudget, replenishAmountPerSlot: wq.withdrawThrottle.replenishAmountPerSlot, remainingBudget: wq.withdrawThrottle.remainingBudget, totalQueuedAmount: wq.totalQueuedAmount });
  }
  assertSame(arenaViews.map(({ slot, remainingBudget, ...x }) => x)[0], arenaViews.map(({ slot, remainingBudget, ...x }) => x)[1], 'withdraw queue parameters');
  e.withdrawQueueHeader = arenaViews;
  const keysApi = await fetch('https://perp-api.phoenix.trade/v1/view/exchange/keys', { signal: AbortSignal.timeout(30000) }).then((r) => r.json()).catch(() => null);
  e.apiKeysAgree = keysApi ? keysApi.canonicalMint === e.canonicalMint && keysApi.globalVault === e.globalVault && keysApi.withdrawQueue === e.withdrawQueue && JSON.stringify(keysApi.globalTraderIndex) === JSON.stringify(e.gti) && JSON.stringify(keysApi.activeTraderBuffer) === JSON.stringify(e.atb) : null;
  return e;
}
const vaultPhx = () => ata(VAULT, new PublicKey(ex.canonicalMint));
const common = () => ({ programAddress: ETERNAL.toBase58(), logAuthorityAddress: LOG_AUTHORITY, globalConfigurationAddress: GLOBAL_CONFIG.toBase58() });
const emberAccounts = () => ({ exchange: { usdcMint: USDC.toBase58(), canonicalMint: ex.canonicalMint, emberState: EMBER_STATE.toBase58(), emberVault: ex.emberVault }, trader: { authority: VAULT.toBase58(), usdcTokenAccount: ata(VAULT).toBase58(), phoenixTokenAccount: vaultPhx().toBase58() } });
const toWeb3 = (ix) => new TransactionInstruction({ programId: new PublicKey(ix.programAddress), keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.address), isSigner: a.role >= 2, isWritable: (a.role & 1) === 1 })), data: Buffer.from(ix.data) });

// ---------------------------------------------------------------- chain reads
function traderView(account) {
  if (!account) return null;
  const t = json(sdk.decodeTrader(Buffer.from(account.data, 'base64')));
  const entry = (t.positions?.entries ?? []).find((p) => Number(p.key) === SOL_ASSET_ID);
  return { authority: t.authority, positionAuthority: t.positionAuthority, collateral: t.state.quoteLotCollateral, flags: t.state.flags, positionsLen: t.positions?.len, solBaseLots: entry ? entry.value.baseLotPosition : '0', solVirtualQuoteLots: entry ? entry.value.virtualQuoteLotPosition : '0', lastDepositSlot: t.lastDepositSlot, positions: t.positions, dataSha256: hash(Buffer.from(account.data, 'base64')) };
}
async function snapshot() {
  const v = await verified([TRADER_PDA, VAULT, ata(VAULT), vaultPhx(), RIG, ata(RIG)]);
  const [trader, vault, vUsdc, vPhx, rig, rUsdc] = v.accounts;
  if (!trader || trader.owner !== ETERNAL.toBase58()) throw new Error('STOP: vault trader account missing');
  const t = traderView(trader);
  if (t.authority !== VAULT.toBase58()) throw new Error('STOP: trader authority is not the vault');
  return { slots: v.slots, trader: t, vaultLamports: vault?.lamports ?? '0', vaultUsdc: String(tokenAmount(vUsdc)), vaultPhoenixToken: vPhx ? String(tokenAmount(vPhx)) : null, vaultPhoenixDelegate: tokenDelegate(vPhx), rigLamports: rig.lamports, rigUsdc: String(tokenAmount(rUsdc)) };
}
// Best resting prices from the chain order book, both endpoints, worst of the two for our side.
async function book() {
  const views = [];
  for (const e of ENDPOINTS) {
    const r = await rpc(e, 'getAccountInfo', [SOL_MARKET.toBase58(), { encoding: 'base64', commitment: 'finalized' }]);
    if (r.value.owner !== ETERNAL.toBase58()) throw new Error('STOP: SOL market owner');
    const ob = sdk.decodeOrderbook(Buffer.from(r.value.data[0], 'base64'));
    const slot = BigInt(r.context.slot);
    const live = (o) => o.order.lastValidSlot === null || BigInt(o.order.lastValidSlot) >= slot;
    const bids = ob.bids.filter(live).map((o) => BigInt(o.orderId.priceInTicks)), asks = ob.asks.filter(live).map((o) => BigInt(o.orderId.priceInTicks));
    if (!bids.length || !asks.length) throw new Error('STOP: empty side on the SOL book');
    views.push({ endpoint: e, slot: r.context.slot, bestBidTicks: String(bids.reduce((a, b) => (b > a ? b : a))), bestAskTicks: String(asks.reduce((a, b) => (b < a ? b : a))), tickSize: String(ob.header.tickSizeInQuoteLotsPerBaseLot), baseLotsDecimals: ob.header.baseLotsDecimals, assetId: ob.header.assetId, marketStatus: ob.header.marketStatus });
  }
  if (views.some((v) => v.assetId !== SOL_ASSET_ID || v.tickSize !== '100' || v.baseLotsDecimals !== 2)) throw new Error('STOP: SOL market parameters differ from the pins');
  const bid = views.map((v) => BigInt(v.bestBidTicks)), ask = views.map((v) => BigInt(v.bestAskTicks));
  return { views, bidTicks: bid[0] < bid[1] ? bid[0] : bid[1], askTicks: ask[0] > ask[1] ? ask[0] : ask[1] };
}

// Top-level simulation with the vault marked as a signer and signature checks off: shows what the instructions do
// before any vault transaction exists. It cannot send; the vault has no key.
async function simulateAsVault(label, instructions) {
  const out = [];
  for (const e of ENDPOINTS) {
    const message = new TransactionMessage({ payerKey: RIG, recentBlockhash: PublicKey.default.toBase58(), instructions }).compileToV0Message();
    const tx = new VersionedTransaction(message);
    const r = await rpc(e, 'simulateTransaction', [Buffer.from(tx.serialize()).toString('base64'), { encoding: 'base64', commitment: 'finalized', sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [TRADER_PDA.toBase58(), ata(VAULT).toBase58(), vaultPhx().toBase58()] } }]);
    const [t, u, p] = r.value.accounts ?? [];
    out.push({ endpoint: e, err: r.value.err, unitsConsumed: r.value.unitsConsumed ?? null, logsTail: r.value.logs?.slice(-14) ?? null, trader: t ? (({ positions, ...rest }) => rest)(traderView({ data: t.data[0] })) : null, vaultUsdc: u ? String(tokenAmount({ data: u.data[0] })) : null, vaultPhoenixToken: p ? String(tokenAmount({ data: p.data[0] })) : null });
  }
  const receipt = sender.evidence(`as-vault-${label}`, out);
  state.observations[`asVault-${label}`] = { receipt, results: out.map(({ logsTail, ...r }) => ({ ...r, logsTail: r.err ? logsTail : undefined })) };
  persist();
  return out;
}
const returnTransfer = async () => {
  const v = await verified([VAULT]);
  const lamports = v.accounts[0] ? BigInt(v.accounts[0].lamports) : 0n;
  return lamports > 0n ? [SystemProgram.transfer({ fromPubkey: VAULT, toPubkey: RIG, lamports })] : [];
};
function marketOrder(side, priceInTicks, reduceOnly, clientOrderId) {
  return toWeb3(sdk.buildPlaceMarketOrderIx({ ...common(), trader: VAULT.toBase58(), traderAccount: TRADER_PDA.toBase58(), perpAssetMap: PERP_ASSET_MAP, orderbook: SOL_MARKET.toBase58(), splineCollection: ex.spline, activeTraderBuffer: ex.atb, globalTraderIndex: ex.gti,
    orderPacket: { side, priceInTicks, numBaseLots: LOTS, numQuoteLots: null, minBaseLotsToFill: LOTS, minQuoteLotsToFill: 1n, selfTradeBehavior: sdk.SelfTradeBehavior.Abort, matchLimit: null, clientOrderId, lastValidSlot: null, orderFlags: reduceOnly ? sdk.OrderFlags.ReduceOnly : sdk.OrderFlags.None, cancelExisting: false } }));
}
function stopIfFailed(label, sims) {
  if (sims.some((s) => s.err)) throw new Error(`STOP: as-vault simulation of ${label} failed: ${JSON.stringify(sims.map((s) => s.err))} | ${sims[0].logsTail?.slice(-4).join(' | ')}`);
}
async function observe(label) { const s = await snapshot(); state.observations[label] = s; persist(); return s; }
function innerReport(label) {
  const rec = state.steps[`${label}-execute`];
  const tx = load(rec.transaction.path, null);
  const logs = tx?.meta?.logMessages ?? [];
  return { invokes: logs.filter((l) => / invoke \[\d\]$/.test(l)).map((l) => l.replace(/^Program /, '')), consumed: logs.filter((l) => / consumed \d+ of \d+ compute units$/.test(l)).map((l) => l.replace(/^Program /, '')) };
}

let locked = false;
try {
  mkdirSync(`${ROOT}/.run-lock`); locked = true;
  const x1a = load('tools/gates/x1a/state.json', null);
  if (x1a?.status !== 'PASS') throw new Error('G-X1a has not passed: no vault trader account to trade with');
  state.status = 'IN_PROGRESS'; delete state.error; persist();
  sender = makeSender({ state, persist, statePath: STATE, rig: mode === 'run' ? loadRig() : null, ledgerPaths: LEDGER, receiptsDir: `${ROOT}/receipts`, confirmedPath: `${ROOT}/confirmed.jsonl` });
  ex = await exchange(); state.exchange = ex; persist();
  if (state.pending) await sender.resolvePending();
  state.initialBalances ??= await sender.balances();
  const start = await observe('start');

  if (mode === 'preflight') {
    const b = await book(); state.observations.preflightBook = b.views; persist();
    // Rehearsals: one simulated transaction each, the rig funding the vault inside it, the vault marked as signer.
    // Nothing is sent; they show mainnet amounts (fees on deposit and withdraw, fills) before any funds move.
    const fundIxs = [createAssociatedTokenAccountIdempotentInstruction(RIG, vaultPhx(), VAULT, new PublicKey(ex.canonicalMint)), createTransferInstruction(ata(RIG), ata(VAULT), RIG, DEPOSIT)];
    const depositIxs = [toWeb3(await sdk.buildEmberDepositIxResolved({ ...emberAccounts(), amount: DEPOSIT })), toWeb3(sdk.buildDepositFundsIx({ ...common(), trader: VAULT.toBase58(), mint: ex.canonicalMint, traderAccount: TRADER_PDA.toBase58(), traderTokenAccount: vaultPhx().toBase58(), globalVault: ex.globalVault, globalTraderIndex: ex.gti, activeTraderBuffer: ex.atb, amount: DEPOSIT }))];
    const wf = (amount) => toWeb3(sdk.buildWithdrawFundsIx({ ...common(), trader: VAULT.toBase58(), traderAccount: TRADER_PDA.toBase58(), mint: ex.canonicalMint, perpAssetMap: PERP_ASSET_MAP, destinationTokenAccount: vaultPhx().toBase58(), globalVault: ex.globalVault, withdrawQueue: ex.withdrawQueue, globalTraderIndex: ex.gti, activeTraderBuffer: ex.atb, amount }));
    const rehearsals = {
      'rehearse-deposit': [...fundIxs, ...depositIxs],
      'rehearse-deposit-withdraw-all': [...fundIxs, ...depositIxs, wf(DEPOSIT)],
      'rehearse-deposit-open': [...fundIxs, ...depositIxs, marketOrder(sdk.Side.Ask, (b.bidTicks * (10000n - SLIPPAGE_BPS)) / 10000n, false, 1n)],
      'rehearse-deposit-open-close': [...fundIxs, ...depositIxs, marketOrder(sdk.Side.Ask, (b.bidTicks * (10000n - SLIPPAGE_BPS)) / 10000n, false, 1n), marketOrder(sdk.Side.Bid, (b.askTicks * (10000n + SLIPPAGE_BPS) + 9999n) / 10000n, true, 2n)],
    };
    const summary = {};
    for (const [label, ixs] of Object.entries(rehearsals)) {
      const bytes = new VersionedTransaction(new TransactionMessage({ payerKey: RIG, recentBlockhash: PublicKey.default.toBase58(), instructions: ixs }).compileToV0Message()).serialize().length;
      try { const r = await simulateAsVault(label, ixs); summary[label] = { bytes, results: r.map((x) => ({ err: x.err, cu: x.unitsConsumed, collateral: x.trader?.collateral, solBaseLots: x.trader?.solBaseLots, vaultUsdc: x.vaultUsdc, vaultPhoenixToken: x.vaultPhoenixToken, logs: x.err ? x.logsTail.slice(-5) : undefined })) }; }
      catch (e) { summary[label] = { bytes, error: e.message }; }
    }
    state.observations.rehearsals = summary; persist();
    console.log(JSON.stringify({ exchange: ex, start: { ...start, trader: { ...start.trader, positions: undefined } }, book: b.views, rehearsals: summary }, null, 1));
  } else if (mode === 'run') {
    // 1. Fund: the rig creates the vault's Phoenix-token account (rig pays its rent) and sends 5 USDC to the vault.
    await sender.send('fund', [
      createAssociatedTokenAccountIdempotentInstruction(RIG, vaultPhx(), VAULT, new PublicKey(ex.canonicalMint)),
      createTransferInstruction(ata(RIG), ata(VAULT), RIG, DEPOSIT),
    ], { maxLamports: 2_100_000n, maxUsdc: DEPOSIT, programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' });

    // 2. Deposit
    if (!state.steps['deposit-execute']) {
      const s = await snapshot();
      if (BigInt(s.vaultUsdc) < DEPOSIT && !state.vaultTransactions?.deposit) throw new Error('STOP: vault USDC below the deposit');
      await sender.vaultTransaction('deposit', async () => {
        const inner = [toWeb3(await sdk.buildEmberDepositIxResolved({ ...emberAccounts(), amount: DEPOSIT })),
          toWeb3(sdk.buildDepositFundsIx({ ...common(), trader: VAULT.toBase58(), mint: ex.canonicalMint, traderAccount: TRADER_PDA.toBase58(), traderTokenAccount: vaultPhx().toBase58(), globalVault: ex.globalVault, globalTraderIndex: ex.gti, activeTraderBuffer: ex.atb, amount: DEPOSIT }))];
        const sims = await simulateAsVault('deposit', inner); stopIfFailed('deposit', sims);
        return inner;
      });
    }
    let s = state.observations.afterDeposit ?? await observe('afterDeposit');
    if (BigInt(s.trader.collateral) <= 0n) throw new Error(`STOP: no collateral after deposit (${s.trader.collateral})`);
    if (!state.steps['reclaim-deposit']) await sender.reclaim('deposit');

    // 3. Open: sell 0.01 SOL at market (IOC), limit 3% under the lower best bid of the two endpoints.
    if (!state.steps['open-execute']) {
      await sender.vaultTransaction('open', async () => {
        const b = await book(); const limit = (b.bidTicks * (10000n - SLIPPAGE_BPS)) / 10000n;
        state.observations.openBook = { ...b, limitTicks: String(limit) }; persist();
        const order = marketOrder(sdk.Side.Ask, limit, false, 1n);
        const sims = await simulateAsVault('open', [order]); stopIfFailed('open', sims);
        if (sims.some((x) => x.trader?.solBaseLots !== '-1')) throw new Error(`STOP: as-vault open did not fill one lot short: ${sims.map((x) => x.trader?.solBaseLots)}`);
        return [order, ...(await returnTransfer())];
      });
    }
    s = state.observations.afterOpen ?? await observe('afterOpen');
    if (s.trader.solBaseLots !== '-1') throw new Error(`STOP: position after open is ${s.trader.solBaseLots} base lots, expected -1`);
    if (!state.steps['reclaim-open']) await sender.reclaim('open');

    // 4. Close: reduce-only buy 0.01 SOL, limit 3% over the higher best ask.
    if (!state.steps['close-execute']) {
      await sender.vaultTransaction('close', async () => {
        const b = await book(); const limit = (b.askTicks * (10000n + SLIPPAGE_BPS) + 9999n) / 10000n;
        state.observations.closeBook = { ...b, limitTicks: String(limit) }; persist();
        const order = marketOrder(sdk.Side.Bid, limit, true, 2n);
        const sims = await simulateAsVault('close', [order]); stopIfFailed('close', sims);
        if (sims.some((x) => x.trader?.solBaseLots !== '0')) throw new Error(`STOP: as-vault close left ${sims.map((x) => x.trader?.solBaseLots)} base lots`);
        return [order, ...(await returnTransfer())];
      });
    }
    s = state.observations.afterClose ?? await observe('afterClose');
    if (s.trader.solBaseLots !== '0') throw new Error(`STOP: position after close is ${s.trader.solBaseLots} base lots`);
    if (!state.steps['reclaim-close']) await sender.reclaim('close');

    // 5. Withdraw the exact collateral: approve(Phoenix ATA -> Ember state), WithdrawFunds, EmberWithdraw.
    if (!state.steps['withdraw-execute']) {
      await sender.vaultTransaction('withdraw', async () => {
        const now = await observe('beforeWithdraw');
        const amount = BigInt(now.trader.collateral);
        const phoenixBefore = BigInt(now.vaultPhoenixToken ?? '0');
        // Step one: WithdrawFunds alone shows how many Phoenix tokens arrive for this amount.
        const wf = toWeb3(sdk.buildWithdrawFundsIx({ ...common(), trader: VAULT.toBase58(), traderAccount: TRADER_PDA.toBase58(), mint: ex.canonicalMint, perpAssetMap: PERP_ASSET_MAP, destinationTokenAccount: vaultPhx().toBase58(), globalVault: ex.globalVault, withdrawQueue: ex.withdrawQueue, globalTraderIndex: ex.gti, activeTraderBuffer: ex.atb, amount }));
        const probe = await simulateAsVault('withdraw-funds-only', [wf]); stopIfFailed('withdraw-funds-only', probe);
        const arrives = probe.map((x) => BigInt(x.vaultPhoenixToken) - phoenixBefore);
        if (arrives[0] !== arrives[1] || arrives[0] <= 0n) throw new Error(`STOP: Phoenix tokens arriving differ or are zero: ${arrives}`);
        state.observations.withdrawArithmetic = { collateral: String(amount), phoenixTokensArriving: String(arrives[0]), difference: String(amount - arrives[0]), collateralAfter: probe[0].trader?.collateral }; persist();
        const out = arrives[0] + phoenixBefore;
        const inner = [createApproveInstruction(vaultPhx(), EMBER_STATE, VAULT, out), wf, toWeb3(await sdk.buildEmberWithdrawIxResolved({ ...emberAccounts(), amount: out }))];
        const sims = await simulateAsVault('withdraw', inner); stopIfFailed('withdraw', sims);
        if (sims.some((x) => x.trader?.collateral !== '0' || x.vaultPhoenixToken !== '0')) throw new Error(`STOP: as-vault withdraw leaves collateral ${sims.map((x) => x.trader?.collateral)} / Phoenix token ${sims.map((x) => x.vaultPhoenixToken)}`);
        return [...inner, ...(await returnTransfer())];
      });
    }
    s = state.observations.afterWithdraw ?? await observe('afterWithdraw');
    if (s.trader.collateral !== '0') throw new Error(`STOP: collateral after withdraw is ${s.trader.collateral}`);
    if (!state.steps['reclaim-withdraw']) await sender.reclaim('withdraw');

    // 6. Sweep: all vault USDC to the rig, close the empty Phoenix-token account to the rig, vault SOL to the rig.
    if (!state.steps['sweep-execute']) {
      await sender.vaultTransaction('sweep', async () => {
        const now = await observe('beforeSweep');
        const ixs = [];
        if (BigInt(now.vaultUsdc) > 0n) ixs.push(createTransferInstruction(ata(VAULT), ata(RIG), VAULT, BigInt(now.vaultUsdc)));
        if (now.vaultPhoenixToken === '0') ixs.push(createCloseAccountInstruction(vaultPhx(), RIG, VAULT));
        ixs.push(...(await returnTransfer()));
        const sims = await simulateAsVault('sweep', ixs); stopIfFailed('sweep', sims);
        return ixs;
      });
    }
    if (!state.steps['reclaim-sweep']) await sender.reclaim('sweep');
    const end = await observe('end');
    state.finalBalances = await sender.balances();
    const fills = { open: state.observations.afterOpen.trader.solBaseLots === '-1', close: state.observations.afterClose.trader.solBaseLots === '0', withdrawnCollateralZero: state.observations.afterWithdraw.trader.collateral === '0', usdcBackInVault: BigInt(state.observations.afterWithdraw.vaultUsdc) > 0n, sweptToRig: end.vaultUsdc === '0' };
    state.acceptance = fills;
    state.innerLogs = Object.fromEntries(['deposit', 'open', 'close', 'withdraw', 'sweep'].map((l) => [l, innerReport(l)]));
    state.status = Object.values(fills).every(Boolean) ? 'PASS' : 'FAIL';
    state.finishedAt = new Date().toISOString(); persist();
    console.log(JSON.stringify({ status: state.status, acceptance: fills, spent: state.spent, end: { ...end, trader: { ...end.trader, positions: undefined } } }));
  } else throw new Error('Unknown mode');
} catch (error) {
  state.status = 'FAIL'; state.error = { message: error.message, at: new Date().toISOString() }; persist();
  try { state.observations.atError = await snapshot(); persist(); } catch { /* reads failed too */ }
  console.error(error.stack); process.exitCode = 1;
} finally {
  if (locked) rmdirSync(`${ROOT}/.run-lock`);
}
