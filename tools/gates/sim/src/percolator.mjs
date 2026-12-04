// Percolator P0: full Squads v4 path (create multisig -> vault tx create -> proposal -> approve -> execute) in LiteSVM
// with the mainnet core + matcher + Squads binaries and mainnet market/oracle/AMM state cloned at one slot.
import fs from "node:fs";
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { SQUADS, PERC, USDC, TOKEN } from "./addresses.mjs";
import { makeSvm, loadSnapshot, setupMultisig, fundVaultUsdc, nextTxPda, runVaultTx, innerReport, fail, sendV0, tokenAmount, advance, BUFFER_MAX, PACKET } from "./harness.mjs";

const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const P = PERC.core;
const ix = (keys, data) => new TransactionInstruction({ programId: P, keys, data });
const u64ix = (op, v) => { const b = Buffer.alloc(9); b[0] = op; b.writeBigUInt64LE(BigInt(v), 1); return b; };
// instructions.ts:171-216, 299, 408-440
const initPortfolio = (pfl, owner) => ix([w(PERC.dex), w(pfl), r(owner, true)], Buffer.from([5]));
const deposit = (pfl, dep, src, amt) => ix([w(PERC.dex), w(pfl), r(dep, true), w(src), r(USDC), w(PERC.dexVault), r(TOKEN)], u64ix(6, amt));
const withdraw = (pfl, owner, dst, amt, trailing = []) => ix([w(PERC.dex), w(pfl), r(owner, true), w(dst), r(USDC), w(PERC.dexVault), r(TOKEN), ...trailing.map((k) => r(k))], u64ix(7, amt));
const refreshLeg = (market, pfl) => ix([w(PERC.dex), w(market), w(pfl)], Buffer.from([10, 0]));
const closeAccount = (acct, auth, dest) => ix([w(acct), r(auth, true), w(dest)], Buffer.from([19]));
function tradeWithMatcher(pfl, taker, legs, extras) {
  const d = Buffer.alloc(2 + 18 * legs.length);
  d[0] = 23; d[1] = legs.length;
  legs.forEach((l, i) => { const o = 2 + 18 * i; d[o] = l.mode; d[o + 1] = l.takerIsLong ? 1 : 0; d.writeBigUInt64LE(l.maxQty, o + 2); d.writeBigUInt64LE(l.limitPrice, o + 10); });
  return ix([w(PERC.dex), w(pfl), r(taker, true), w(PERC.lpPortfolio), r(PERC.matcher), w(PERC.ammCtx), ...legs.map((l) => w(l.market)), ...extras.map((e) => r(e))], d);
}
function parsePfl(b) {
  const legs = [];
  for (let i = 0; i < 14; i++) {
    const o = 144 + 104 * i;
    if (o + 104 > b.length || b[o] === 0) continue;
    legs.push({ side: b[o + 1], market: new PublicKey(b.subarray(o + 16, o + 48)), rawBasis: b.readBigInt64LE(o + 48), posPnl: b.readBigInt64LE(o + 64) });
  }
  return { magic: b.readUInt32LE(0), legCount: b.readUInt32LE(4), owner: new PublicKey(b.subarray(56, 88)), capital: b.readBigUInt64LE(88), legs };
}
// Execute-time prelude (OUTER tx, permissionless): refresh every open LP leg, incl. the traded market's leg
// (OracleAmmMatcher.lean:858-862 stalePortfolio 606 unless mark == feed == last booked feed).
const lpRefresh = (svm) => parsePfl(Buffer.from(svm.getAccount(PERC.lpPortfolio).data)).legs.filter((l) => l.side !== 0).map((l) => refreshLeg(l.market, PERC.lpPortfolio));
const mark = (svm, m) => Buffer.from(svm.getAccount(m).data).readBigUInt64LE(112);

const snap = loadSnapshot("percolator");
const svm = makeSvm({ programs: [SQUADS.program, PERC.core, PERC.matcher], snapshot: snap });
console.log(`LiteSVM: snapshot slot ${snap.slot} (${new Date(snap.blockTime * 1000).toISOString()}), ${svm.featuresDeactivated} non-mainnet features deactivated`);
const ms = setupMultisig(svm);
if (!ms.create.ok) { fail(ms.create); process.exit(1); }
console.log(`multisig ${ms.multisigPda.toBase58()} vault ${ms.vaultPda.toBase58()} (creation fee ${ms.fee}) create CU ${ms.create.cu} size ${ms.create.size}`);
const ata = fundVaultUsdc(svm, ms, 5_000_000n);
const results = { method: "LiteSVM 1.6.3 in-process, mainnet binaries + accounts cloned", snapshotSlot: snap.slot, blockTime: snap.blockTime, vts: [] };

function report(vt, inner, names) {
  const rows = innerReport(vt, inner, names);
  const ex = vt.steps.execute;
  console.log(`\n== ${vt.label}: msg ${vt.msgBytes} B (buffer max ${BUFFER_MAX}); create tx ${vt.steps.create?.size ?? "-"} B inline=${vt.createInlineFits}; execute tx ${ex?.size ?? "-"} B keys=${ex?.keys} CU=${ex?.cu} depth=${ex?.maxDepth} ok=${ex?.ok} outerALT=${!!vt.executeNeedsAlt}`);
  for (const s of ["create", "propose", "approve", "execute"]) if (vt.steps[s] && !vt.steps[s].ok) fail(vt.steps[s]);
  for (const x of rows) console.log(`  ${x.ok ? "OK  " : "FAIL"} ${x.name.padEnd(18)} accts=${x.accounts} data=${x.dataBytes}B cu=${x.cu} depth=${x.depth}${x.err ? " err=" + x.err + " | " + x.errLogs.join(" | ") : ""}`);
  results.vts.push({ label: vt.label, msgBytes: vt.msgBytes, createProposeApproveBytes: vt.createProposeApproveBytes, createInline: vt.createInlineFits, bufferUsed: !!vt.bufferUsed, createSize: vt.steps.create?.size, createCu: vt.steps.create?.cu,
    proposeCu: vt.steps.propose?.cu, approveCu: vt.steps.approve?.cu, executeSize: ex?.size, executeKeys: ex?.keys, executeCu: ex?.cu, executeOk: ex?.ok, maxDepth: ex?.maxDepth,
    outerAlt: !!vt.executeNeedsAlt, rows, executeErr: ex?.err ?? null });
  return rows;
}

// ---- VT-open: createAccount(vault -> E0) ; InitPortfolio(owner = vault) ; Deposit 3 USDC ; TradeWithMatcher BTC short 0.0001
const t1 = nextTxPda(ms);
const E0 = t1.ephemeral(0);
const rent = svm.minimumBalanceForRentExemption(976n);
const btcMark = mark(svm, PERC.btcMarket);
const openInner = [
  SystemProgram.createAccount({ fromPubkey: ms.vaultPda, newAccountPubkey: E0, lamports: Number(rent), space: 976, programId: P }),
  initPortfolio(E0, ms.vaultPda),
  deposit(E0, ms.vaultPda, ata, 3_000_000n),
  tradeWithMatcher(E0, ms.vaultPda, [{ market: PERC.btcMarket, mode: 4, takerIsLong: false, maxQty: 100n, limitPrice: btcMark * 98n / 100n }], [PERC.btcFeed, PERC.ethMarket]),
];
const vt1 = await runVaultTx(svm, ms, "VT-open", openInner, { ephemeralSigners: 1, outerPre: lpRefresh });
report(vt1, openInner, ["createAccount", "InitPortfolio", "DepositCollateral", "TradeWithMatcher"]);
let pfl = svm.getAccount(E0) && parsePfl(Buffer.from(svm.getAccount(E0).data));
if (pfl) console.log(`  E0 ${E0.toBase58()} owner@56=${pfl.owner.toBase58()} (vault match ${pfl.owner.equals(ms.vaultPda)}) capital=${pfl.capital} legs=${JSON.stringify(pfl.legs.map((l) => ({ side: l.side, rawBasis: String(l.rawBasis) })))}`);
const tradeLog = (vt1.steps.execute?.logs ?? []).filter((l) => /Program data|Program log/.test(l)).slice(0, 6);
console.log("  core/matcher log lines:", tradeLog.join(" || ").slice(0, 500));

// ---- Workaround (--patch-adl, LOCAL ONLY): mainnet BTC adlShort < ADL_ONE makes isRamping = 1 (Program.lean:2435-2437),
// so the OracleAmm refuses inventory-increasing fills with 600 (OracleAmmMatcher.lean:949). Patch it to isolate the CPI path.
const PATCH = process.argv.includes("--patch-adl");
if (PATCH) {
  const m = svm.getAccount(PERC.btcMarket);
  console.log(`  PATCH: BTC adlShort ${m.data.readBigUInt64LE(296)} -> 1000000000 (local only)`);
  m.data.writeBigUInt64LE(1_000_000_000n, 296);
  svm.setAccount(PERC.btcMarket, m);
}
results.patchAdl = PATCH;
// ---- VT-close: TradeWithMatcher BTC NETTED buy 0.0001
const closeInner = [
  tradeWithMatcher(E0, ms.vaultPda, [{ market: PERC.btcMarket, mode: 4, takerIsLong: true, maxQty: 100n, limitPrice: mark(svm, PERC.btcMarket) * 102n / 100n }], [PERC.btcFeed, PERC.ethMarket]),
];
const vt2 = await runVaultTx(svm, ms, "VT-close", closeInner, { outerPre: lpRefresh });
report(vt2, closeInner, ["TradeWithMatcher"]);
if (!svm.getAccount(E0)) { console.log("E0 does not exist; stopping"); process.exit(1); }
pfl = parsePfl(Buffer.from(svm.getAccount(E0).data));
console.log(`  E0 after close: capital=${pfl.capital} legCount=${pfl.legCount} legs=${JSON.stringify(pfl.legs.map((l) => ({ side: l.side, rawBasis: String(l.rawBasis), posPnl: String(l.posPnl) })))}`);

// ---- realize flat legs first (permissionless RefreshLeg, any fee payer), then read the exact capital for the exit proposal
if (pfl.legs.length) {
  const rr = sendV0(svm, ms.member, [ms.member], pfl.legs.map((l) => refreshLeg(l.market, E0)), "pre-exit RefreshLeg (permissionless)");
  if (!rr.ok) fail(rr);
  advance(svm);
  pfl = parsePfl(Buffer.from(svm.getAccount(E0).data));
  console.log(`  E0 after RefreshLeg: capital=${pfl.capital} legCount=${pfl.legCount} legs=${pfl.legs.length}`);
}

// ---- VT-exit: WithdrawCollateral(exact capital) ; CloseAccount(E0 -> vault)
const legMarkets = pfl.legs.map((l) => l.market);
const exitInner = [withdraw(E0, ms.vaultPda, ata, pfl.capital, legMarkets), closeAccount(E0, ms.vaultPda, ms.vaultPda)];
const vt3 = await runVaultTx(svm, ms, "VT-exit", exitInner, { outerPre: () => legMarkets.map((m) => refreshLeg(m, E0)) });
report(vt3, exitInner, ["WithdrawCollateral", "CloseAccount"]);
console.log(`  E0 exists after exit: ${!!svm.getAccount(E0) && svm.getAccount(E0).lamports > 0n}; vault USDC ${tokenAmount(svm, ata)} (start 5000000)`);
results.final = { vaultUsdc: String(tokenAmount(svm, ata)), e0Closed: !(svm.getAccount(E0) && svm.getAccount(E0).lamports > 0n) };
fs.writeFileSync(new URL(PATCH ? "../results/percolator-patch-adl.json" : "../results/percolator.json", import.meta.url), JSON.stringify(results, (k, v) => (typeof v === "bigint" ? String(v) : v), 1));
