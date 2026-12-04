// G-P0b: Percolator bilateral `Trade` (op 11) between a Squads v4 vault portfolio and a counterparty portfolio owned by an
// ordinary keypair. Full Squads path (vault_transaction_create -> proposal_create -> proposal_approve ->
// vault_transaction_execute) in LiteSVM 1.6.3 with mainnet binaries and mainnet market state cloned at one slot.
// No AMM, no matcher. Local only: nothing is sent to any cluster.
// Run: npx tsx src/p0b/p0b.mjs   -> results/p0b.json
import fs from "node:fs";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, ComputeBudgetProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { SQUADS, PERC, USDC, TOKEN } from "../addresses.mjs";
import {
  makeSvm, loadSnapshot, setupMultisig, fundVaultUsdc, nextTxPda, sendV0, v0Size, shimConnection, advance, tokenAmount, fail,
  BUFFER_MAX, PACKET,
} from "../harness.mjs";

const LEAN = "/home/claude/code/opensquadron-research/percolator-lean/Percolator";
const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const P = PERC.core;
const ix = (keys, data) => new TransactionInstruction({ programId: P, keys, data });
const u64ix = (op, v) => { const b = Buffer.alloc(9); b[0] = op; b.writeBigUInt64LE(BigInt(v), 1); return b; };

// percolator-cli/src/lean/instructions.ts (same builders as src/percolator.mjs)
const initPortfolio = (pfl, owner) => ix([w(PERC.dex), w(pfl), r(owner, true)], Buffer.from([5]));
const deposit = (pfl, dep, src, amt) => ix([w(PERC.dex), w(pfl), r(dep, true), w(src), r(USDC), w(PERC.dexVault), r(TOKEN)], u64ix(6, amt));
const withdraw = (pfl, owner, dst, amt, trailing = []) => ix([w(PERC.dex), w(pfl), r(owner, true), w(dst), r(USDC), w(PERC.dexVault), r(TOKEN), ...trailing.map((k) => r(k))], u64ix(7, amt));
const refreshLeg = (market, pfl) => ix([w(PERC.dex), w(market), w(pfl)], Buffer.from([10, 0]));
const closeAccount = (acct, auth, dest) => ix([w(acct), r(auth, true), w(dest)], Buffer.from([19]));
// op 11 Trade (instructions.ts:225-239; Program.lean:1738-1782): [dex w, market w, pflL w, ownerL s, pflS w, ownerS s]
// data: op u8 | mode u8 | qty u64 | execPrice u64 (0 = at mark). Modes: 0 OPEN, 1 CLOSE, 4 NETTED (constants.ts:252).
function trade({ market, longPfl, longOwner, shortPfl, shortOwner, mode, qty, execPrice = 0n, longSigns = true, shortSigns = true }) {
  const d = Buffer.alloc(18);
  d[0] = 11; d[1] = mode; d.writeBigUInt64LE(BigInt(qty), 2); d.writeBigUInt64LE(BigInt(execPrice), 10);
  return ix([w(PERC.dex), w(market), w(longPfl), r(longOwner, longSigns), w(shortPfl), r(shortOwner, shortSigns)], d);
}

// ---------------------------------------------------------------- state decoders (Layout.lean MktOff / PflOff / LegOff)
function parsePfl(b) {
  const legs = [];
  for (let i = 0; i < 8; i++) {
    const o = 144 + 104 * i;
    if (b[o] === 0) continue;
    legs.push({ slot: i, side: b[o + 1], market: new PublicKey(b.subarray(o + 16, o + 48)).toBase58(), rawBasis: b.readBigUInt64LE(o + 48),
      posPnl: b.readBigUInt64LE(o + 64), lockedMm: b.readBigUInt64LE(o + 96) });
  }
  return { legCount: b[4], owner: new PublicKey(b.subarray(56, 88)), capital: b.readBigUInt64LE(88), totalLockedMm: b.readBigUInt64LE(16), legs };
}
function parseMkt(b) {
  const u = (o) => b.readBigUInt64LE(o);
  return { status: b[4], deficitMode: b[5], marketId: u(8), markPrice: u(112), lastOracleSlot: u(120), maxStaleness: u(144), imBps: u(160), mmBps: u(168),
    tradeFeeBps: u(184), maxMoveBps: u(192), oiLong: u(256), oiShort: u(264), rawBasisLong: u(272), rawBasisShort: u(280), adlLong: u(288), adlShort: u(296) };
}
const pflOf = (svm, k) => { const a = svm.getAccount(k); return a ? parsePfl(Buffer.from(a.data)) : null; };
const mktOf = (svm, k) => parseMkt(Buffer.from(svm.getAccount(k).data));
const ceilDiv = (a, b) => (a + b - 1n) / b;
// Program.lean:1667-1680 legCloseCapU64, mirrored client side to size a full close at proposal time.
function legCloseCap(m, pfl, side) {
  const leg = pfl.legs.find((l) => l.market === PERC.btcMarket.toBase58() && l.side === side);
  if (!leg || leg.rawBasis === 0n) return 0n;
  const oi = side === 1 ? m.oiLong : m.oiShort;
  const raw = side === 1 ? m.rawBasisLong : m.rawBasisShort;
  if (oi === 0n || raw === 0n) return 0n;
  if (oi === raw) return leg.rawBasis < oi ? leg.rawBasis : oi;
  const q = ceilDiv(leg.rawBasis * oi, raw);
  return q < oi ? q : oi;
}

// ---------------------------------------------------------------- error decoding from source
const layout = fs.readFileSync(`${LEAN}/Layout.lean`, "utf8").split("\n");
const PERR = {};
{ let inP = false; layout.forEach((l, i) => {
  if (/^namespace PErr/.test(l)) inP = true; else if (/^end PErr/.test(l)) inP = false;
  else if (inP) { const m = l.match(/def (\w+)\s*:\s*UInt64\s*:=\s*(\d+)\s*(?:--\s*(.*))?/); if (m) PERR[+m[2]] = { name: m[1], ref: `percolator-lean/Percolator/Layout.lean:${i + 1}`, note: m[3] ?? null }; }
}); }
function decodeErr(res) {
  if (!res || res.ok) return null;
  const all = (res.logs ?? []).join("\n");
  const m = all.match(/Program (\w+) failed: custom program error: 0x([0-9a-f]+)/);
  if (m) {
    const code = parseInt(m[2], 16);
    if (m[1] === P.toBase58()) return { program: "percolator-core", code, ...(PERR[code] ?? { name: "unknown" }) };
    if (m[1] === SQUADS.program.toBase58()) {
      const an = all.match(/Error Code: (\w+)\. Error Number: (\d+)\. Error Message: ([^\n]*)/);
      return { program: "squads-v4", code, name: an?.[1] ?? null, meaning: an?.[3] ?? null };
    }
    return { program: m[1], code };
  }
  const b = all.match(/Program (\w+) failed: ([^\n]*)/);
  if (b) return { program: b[1] === P.toBase58() ? "percolator-core" : b[1], code: null, name: b[2],
    ref: /signature/.test(b[2]) && b[1] === P.toBase58() ? "percolator-lean/Percolator/Program.lean:29-30 (requireSigner -> Err.missingRequiredSignature)" : null };
  return { program: null, code: null, name: res.err };
}

// ---------------------------------------------------------------- Squads vault tx with extra outer signers
// Same steps as harness.runVaultTx, plus `extraSigners` on the execute transaction. A message signer that is neither the
// vault nor an ephemeral PDA must sign the outer transaction (squads v4 executable_transaction_message.rs:84-91); the SDK
// marks it isSigner in the execute metas (@sqds/multisig accountsForTransactionExecute).
async function runVt(svm, ms, label, inner, { ephemeralSigners = 0, extraSigners = [], outerPre = () => [], cuLimit = 200_000 } = {}) {
  const { idx } = nextTxPda(ms);
  const msg = new TransactionMessage({ payerKey: ms.vaultPda, recentBlockhash: PublicKey.default.toBase58(), instructions: inner });
  const msgBytes = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message: msg, addressLookupTableAccounts: [], vaultPda: ms.vaultPda }).length;
  const out = { label, idx: Number(idx), msgBytes, steps: {} };
  const createIx = multisig.instructions.vaultTransactionCreate({ multisigPda: ms.multisigPda, transactionIndex: idx, creator: ms.member.publicKey,
    rentPayer: ms.member.publicKey, vaultIndex: 0, ephemeralSigners, transactionMessage: msg, addressLookupTableAccounts: [] });
  const proposeIx = multisig.instructions.proposalCreate({ multisigPda: ms.multisigPda, transactionIndex: idx, creator: ms.member.publicKey, rentPayer: ms.member.publicKey });
  const approveIx = multisig.instructions.proposalApprove({ multisigPda: ms.multisigPda, transactionIndex: idx, member: ms.member.publicKey });
  const cb = ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 });
  out.createProposeApproveBytes = v0Size(ms.member.publicKey, [cb, createIx, proposeIx, approveIx]).bytes;
  out.steps.create = sendV0(svm, ms.member, [ms.member], [cb, createIx], `${label}: vault_transaction_create`);
  if (!out.steps.create.ok) return out;
  ms.index = idx; advance(svm);
  out.steps.propose = sendV0(svm, ms.member, [ms.member], [proposeIx], `${label}: proposal_create`); advance(svm);
  out.steps.approve = sendV0(svm, ms.member, [ms.member], [approveIx], `${label}: proposal_approve`); advance(svm);
  const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
    connection: shimConnection(svm), multisigPda: ms.multisigPda, transactionIndex: idx, member: ms.member.publicKey });
  const outer = [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...outerPre(svm), instruction];
  const est = v0Size(ms.member.publicKey, outer, lookupTableAccounts);
  const nSig = est.message.header.numRequiredSignatures;
  out.executeSigners = est.message.staticAccountKeys.slice(0, nSig).map((k) => k.toBase58());
  out.executeMetaSigners = instruction.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58());
  out.outerPrelude = outer.length - 2;
  const signers = [ms.member, ...extraSigners.filter((k) => !k.publicKey.equals(ms.member.publicKey))];
  const missing = out.executeSigners.filter((s) => !signers.some((k) => k.publicKey.toBase58() === s));
  if (missing.length) out.steps.execute = { label: `${label}: vault_transaction_execute`, ok: false, err: `cannot sign: missing keys ${missing.join(",")}`, logs: [], size: est.bytes, keys: est.totalKeys };
  else out.steps.execute = sendV0(svm, ms.member, signers, outer, `${label}: vault_transaction_execute`, lookupTableAccounts);
  advance(svm);
  return out;
}

function innerRows(vt, inner, names) {
  const ex = vt.steps.execute;
  const d2 = (ex?.calls ?? []).filter((c) => c.depth === 2 && c.root === SQUADS.program.toBase58());
  return inner.map((x, i) => {
    const c = d2[i] ?? null;
    return { name: names[i], program: x.programId.toBase58(), accounts: new Set(x.keys.map((k) => k.pubkey.toBase58())).size, dataBytes: x.data.length,
      signerMetas: x.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()),
      ok: c ? c.ok : false, cu: c ? c.cu : null, depth: c ? c.maxDepth : null, err: c && !c.ok ? c.err : c ? null : "not reached", errLogs: c && !c.ok ? c.logs.slice(-3) : [], programLogs: c ? c.logs.slice(-4) : [] };
  });
}

function vtSummary(vt, rows) {
  const ex = vt.steps.execute;
  return { label: vt.label, txIndex: vt.idx, innerMsgBytes: vt.msgBytes, createTxBytes: vt.steps.create?.size ?? null, createCu: vt.steps.create?.cu ?? null,
    createProposeApproveBytes: vt.createProposeApproveBytes, proposeCu: vt.steps.propose?.cu ?? null, approveCu: vt.steps.approve?.cu ?? null,
    createOk: !!vt.steps.create?.ok, proposeOk: !!vt.steps.propose?.ok, approveOk: !!vt.steps.approve?.ok,
    executeOk: !!ex?.ok, executeTxBytes: ex?.size ?? null, executeKeys: ex?.keys ?? null, executeCu: ex?.cu ?? null, executeMaxDepth: ex?.maxDepth ?? null,
    executeSigners: vt.executeSigners, outerPreludeIxs: vt.outerPrelude, executeError: decodeErr(ex), rows,
    createError: vt.steps.create && !vt.steps.create.ok ? decodeErr(vt.steps.create) ?? vt.steps.create.err : null };
}

function log(vt, rows) {
  const ex = vt.steps.execute;
  console.log(`\n== ${vt.label}: msg ${vt.msgBytes} B; create tx ${vt.steps.create?.size ?? "-"} B (+p+a ${vt.createProposeApproveBytes} B); execute tx ${ex?.size ?? "-"} B keys=${ex?.keys} CU=${ex?.cu} depth=${ex?.maxDepth} ok=${ex?.ok}`);
  console.log(`   execute signers: ${(vt.executeSigners ?? []).join(", ")}`);
  for (const s of ["create", "propose", "approve", "execute"]) if (vt.steps[s] && !vt.steps[s].ok) fail(vt.steps[s]);
  for (const x of rows) console.log(`   ${x.ok ? "OK  " : "FAIL"} ${x.name.padEnd(20)} accts=${x.accounts} data=${x.dataBytes}B cu=${x.cu} depth=${x.depth}${x.err ? " err=" + x.err : ""}`);
}

const fmtPfl = (p) => p && { owner: p.owner.toBase58(), capital: String(p.capital), legCount: p.legCount, totalLockedMm: String(p.totalLockedMm),
  legs: p.legs.map((l) => ({ side: l.side, market: l.market, rawBasis: String(l.rawBasis), posPnl: String(l.posPnl), lockedMm: String(l.lockedMm) })) };
const fmtMkt = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === "bigint" ? String(v) : v]));

// ---------------------------------------------------------------- one full run
async function run({ counterpartyIsMember = false, qty = 100n } = {}) {
  const snap = loadSnapshot("percolator");
  const svm = makeSvm({ programs: [SQUADS.program, PERC.core, PERC.matcher], snapshot: snap });
  const out = { counterpartyIsMember, qty: String(qty), steps: {}, vts: [] };
  const m0 = mktOf(svm, PERC.btcMarket);
  out.btcMarketAtStart = fmtMkt(m0);
  out.oracleAgeSlotsAtStart = String(svm.getClock().slot - m0.lastOracleSlot);
  const ms = setupMultisig(svm);
  if (!ms.create.ok) { fail(ms.create); throw new Error("multisig create failed"); }
  const vaultAta = fundVaultUsdc(svm, ms, 5_000_000n);
  out.multisig = ms.multisigPda.toBase58(); out.vault = ms.vaultPda.toBase58(); out.member = ms.member.publicKey.toBase58();

  // Counterparty: an ordinary keypair, its USDC ATA (balance written locally), its own portfolio (ordinary tx, not Squads).
  const cp = counterpartyIsMember ? ms.member : Keypair.generate();
  if (!counterpartyIsMember) svm.airdrop(cp.publicKey, BigInt(LAMPORTS_PER_SOL));
  const cpAta = getAssociatedTokenAddressSync(USDC, cp.publicKey);
  const cpPflKp = Keypair.generate();
  const cpPfl = cpPflKp.publicKey;
  let rr = sendV0(svm, cp, [cp], [createAssociatedTokenAccountIdempotentInstruction(cp.publicKey, cpAta, cp.publicKey, USDC)], "counterparty USDC ATA");
  if (!rr.ok) { fail(rr); throw new Error("cp ATA failed"); }
  { const a = svm.getAccount(cpAta); const d = Buffer.from(a.data); d.writeBigUInt64LE(5_000_000n, 64); svm.setAccount(cpAta, { ...a, data: d }); }
  const rent = svm.minimumBalanceForRentExemption(976n);
  rr = sendV0(svm, cp, [cp, cpPflKp], [
    SystemProgram.createAccount({ fromPubkey: cp.publicKey, newAccountPubkey: cpPfl, lamports: Number(rent), space: 976, programId: P }),
    initPortfolio(cpPfl, cp.publicKey), deposit(cpPfl, cp.publicKey, cpAta, 3_000_000n)], "counterparty: createAccount + InitPortfolio + Deposit 3 USDC");
  out.counterpartySetup = { ok: rr.ok, cu: rr.cu, txBytes: rr.size, signers: [cp.publicKey.toBase58(), cpPfl.toBase58()], error: decodeErr(rr) };
  if (!rr.ok) { fail(rr); return out; }
  advance(svm);
  out.counterparty = cp.publicKey.toBase58(); out.counterpartyPortfolio = cpPfl.toBase58();

  // ---- VT-open: createAccount(vault -> E0) ; InitPortfolio(E0, owner = vault) ; Deposit 3 USDC ; Trade OPEN (vault short, cp long)
  const t1 = nextTxPda(ms);
  const E0 = t1.ephemeral(0);
  out.vaultPortfolio = E0.toBase58();
  const openInner = [
    SystemProgram.createAccount({ fromPubkey: ms.vaultPda, newAccountPubkey: E0, lamports: Number(rent), space: 976, programId: P }),
    initPortfolio(E0, ms.vaultPda),
    deposit(E0, ms.vaultPda, vaultAta, 3_000_000n),
    trade({ market: PERC.btcMarket, longPfl: cpPfl, longOwner: cp.publicKey, shortPfl: E0, shortOwner: ms.vaultPda, mode: 0, qty }),
  ];
  const vt1 = await runVt(svm, ms, "VT-open", openInner, { ephemeralSigners: 1, extraSigners: [cp] });
  const rows1 = innerRows(vt1, openInner, ["createAccount", "InitPortfolio", "DepositCollateral", "Trade OPEN (op 11 mode 0)"]);
  log(vt1, rows1); out.vts.push(vtSummary(vt1, rows1));
  const tradeRow = rows1[3];
  out.steps.open = tradeRow.ok ? "pass" : (decodeErr(vt1.steps.execute) ?? { name: tradeRow.err });
  out.afterOpen = { vault: fmtPfl(pflOf(svm, E0)), counterparty: fmtPfl(pflOf(svm, cpPfl)), btcMarket: fmtMkt(mktOf(svm, PERC.btcMarket)),
    tradeLogs: tradeRow.programLogs, ammMatcherInvoked: (vt1.steps.execute?.logs ?? []).some((l) => l.includes(PERC.matcher.toBase58())) };
  console.log("   after open:", JSON.stringify({ vault: out.afterOpen.vault?.legs, cp: out.afterOpen.counterparty?.legs }));
  if (!tradeRow.ok) return out;

  // ---- negative check: same close, but the counterparty is NOT a signer in the vault message -> core refuses (requireSigner ownerL)
  const mA = mktOf(svm, PERC.btcMarket);
  const capVault = legCloseCap(mA, pflOf(svm, E0), 2);
  const capCp = legCloseCap(mA, pflOf(svm, cpPfl), 1);
  const closeQty = capVault < capCp ? capVault : capCp;
  out.closeSizing = { vaultShortCloseCap: String(capVault), counterpartyLongCloseCap: String(capCp), closeQty: String(closeQty), ref: "Program.lean:1667-1680 legCloseCapU64" };
  const noSigInner = [trade({ market: PERC.btcMarket, longPfl: cpPfl, longOwner: cp.publicKey, shortPfl: E0, shortOwner: ms.vaultPda, mode: 1, qty: closeQty, longSigns: false })];
  const vtN = await runVt(svm, ms, "VT-close-without-counterparty-signature", noSigInner, {});
  const rowsN = innerRows(vtN, noSigInner, ["Trade CLOSE, ownerL not signer"]);
  log(vtN, rowsN); out.vts.push(vtSummary(vtN, rowsN));
  out.negativeCounterpartyNotSigner = { executeOk: !!vtN.steps.execute?.ok, error: decodeErr(vtN.steps.execute) };

  // ---- VT-close: Trade CLOSE (mode 1), cp long sells, vault short buys back closeQty at mark
  const closeInner = [trade({ market: PERC.btcMarket, longPfl: cpPfl, longOwner: cp.publicKey, shortPfl: E0, shortOwner: ms.vaultPda, mode: 1, qty: closeQty })];
  const vt2 = await runVt(svm, ms, "VT-close", closeInner, { extraSigners: [cp] });
  const rows2 = innerRows(vt2, closeInner, ["Trade CLOSE (op 11 mode 1)"]);
  log(vt2, rows2); out.vts.push(vtSummary(vt2, rows2));
  out.closeLogs = rows2[0].programLogs;
  out.closeAmmMatcherInvoked = (vt2.steps.execute?.logs ?? []).some((l) => l.includes(PERC.matcher.toBase58()));
  out.steps.close = rows2[0].ok ? "pass" : (decodeErr(vt2.steps.execute) ?? { name: rows2[0].err });
  let pv = pflOf(svm, E0);
  out.afterClose = { vault: fmtPfl(pv), counterparty: fmtPfl(pflOf(svm, cpPfl)), btcMarket: fmtMkt(mktOf(svm, PERC.btcMarket)) };
  console.log("   after close:", JSON.stringify({ vaultCapital: String(pv.capital), legCount: pv.legCount, legs: out.afterClose.vault.legs }));

  // Remaining legs (posPnl or dust) are realized by a permissionless RefreshLeg before sizing the exit (as in src/percolator.mjs).
  if (pv.legs.length) {
    const rf = sendV0(svm, ms.member, [ms.member], pv.legs.map((l) => refreshLeg(new PublicKey(l.market), E0)), "pre-exit RefreshLeg");
    out.preExitRefresh = { ok: rf.ok, cu: rf.cu, error: decodeErr(rf) };
    advance(svm); pv = pflOf(svm, E0);
  }

  // ---- VT-exit: WithdrawCollateral(exact capital) ; CloseAccount(E0 -> vault)
  const legMarkets = pv.legs.map((l) => new PublicKey(l.market));
  const exitInner = [withdraw(E0, ms.vaultPda, vaultAta, pv.capital, legMarkets), closeAccount(E0, ms.vaultPda, ms.vaultPda)];
  const vt3 = await runVt(svm, ms, "VT-exit", exitInner, { outerPre: () => legMarkets.map((m) => refreshLeg(m, E0)) });
  const rows3 = innerRows(vt3, exitInner, ["WithdrawCollateral", "CloseAccount"]);
  log(vt3, rows3); out.vts.push(vtSummary(vt3, rows3));
  const exErr = decodeErr(vt3.steps.execute);
  out.steps.withdraw = rows3[0].ok ? "pass" : (exErr ?? { name: rows3[0].err });
  out.steps.closeAccount = rows3[1].ok ? "pass" : rows3[0].ok ? (exErr ?? { name: rows3[1].err }) : { name: "not reached (withdraw failed first)" };
  out.withdrawAmount = String(pv.capital);

  // ---- counterparty exit (ordinary tx signed by its own key): withdraw exact capital + CloseAccount
  let pc = pflOf(svm, cpPfl);
  if (pc?.legs.length) { sendV0(svm, cp, [cp], pc.legs.map((l) => refreshLeg(new PublicKey(l.market), cpPfl)), "cp RefreshLeg"); advance(svm); pc = pflOf(svm, cpPfl); }
  rr = sendV0(svm, cp, [cp], [withdraw(cpPfl, cp.publicKey, cpAta, pc.capital, pc.legs.map((l) => new PublicKey(l.market))), closeAccount(cpPfl, cp.publicKey, cp.publicKey)], "counterparty exit");
  out.counterpartyExit = { ok: rr.ok, cu: rr.cu, txBytes: rr.size, withdrawAmount: String(pc.capital), error: decodeErr(rr) };
  if (!rr.ok) fail(rr);

  out.final = {
    vaultUsdc: String(tokenAmount(svm, vaultAta)), vaultUsdcStart: "5000000", vaultPortfolioClosed: !svm.getAccount(E0),
    counterpartyUsdc: String(tokenAmount(svm, cpAta)), counterpartyUsdcStart: "5000000", counterpartyPortfolioClosed: !svm.getAccount(cpPfl),
    btcMarket: fmtMkt(mktOf(svm, PERC.btcMarket)),
  };
  console.log(`\n   final: vault USDC ${out.final.vaultUsdc} (start 5000000), E0 closed ${out.final.vaultPortfolioClosed}; cp USDC ${out.final.counterpartyUsdc}, cp portfolio closed ${out.final.counterpartyPortfolioClosed}`);
  return out;
}

const snap = loadSnapshot("percolator");
console.log(`snapshot slot ${snap.slot} (${new Date(snap.blockTime * 1000).toISOString()})`);
const main = await run({});
console.log("\n######## variant: counterparty portfolio owned by the member key (one outer signature)");
const oneKey = await run({ counterpartyIsMember: true });

const results = {
  task: "G-P0b", method: "LiteSVM 1.6.3 in-process; mainnet Squads v4, Percolator core and matcher binaries; mainnet accounts from one getMultipleAccounts",
  snapshotSlot: snap.slot, snapshotBlockTime: snap.blockTime, snapshotUtc: new Date(snap.blockTime * 1000).toISOString(),
  limits: { packetBytes: PACKET, bufferMaxBytes: BUFFER_MAX },
  summary: { open: main.steps.open, close: main.steps.close, withdraw: main.steps.withdraw, closeAccount: main.steps.closeAccount },
  signatures: {
    tradeRequires: "both portfolio owners sign: requireSigner ownerL; requireSigner ownerS (percolator-lean/Percolator/Program.lean:1743)",
    squadsRule: "a vault-message signer that is neither the vault nor an ephemeral PDA must sign the outer execute transaction (v4 programs/squads_multisig_program/src/utils/executable_transaction_message.rs:84-91)",
    executeSignerSets: Object.fromEntries(main.vts.map((v) => [v.label, v.executeSigners])),
    executeSignerSetsCounterpartyIsMember: Object.fromEntries(oneKey.vts.map((v) => [v.label, v.executeSigners])),
  },
  run: main,
  variantCounterpartyIsMember: oneKey,
};
fs.writeFileSync(new URL("../../results/p0b.json", import.meta.url), JSON.stringify(results, (k, v) => (typeof v === "bigint" ? String(v) : v), 1));
console.log("RUN_DONE wrote results/p0b.json");
