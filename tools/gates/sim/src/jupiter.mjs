// Jupiter Perps J0: Squads v4 vault creates the smallest increase-position market request (SOL short, USDC collateral)
// and the matching decrease request, full Squads path in LiteSVM with the mainnet Jupiter + Squads binaries and state.
// The keeper fill (increasePosition4 / decreasePosition4) needs Jupiter's permissioned keeper signer: not run here.
import fs from "node:fs";
import crypto from "node:crypto";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { SQUADS, JUP, USDC, TOKEN, ATA, SYSTEM } from "./addresses.mjs";
import { makeSvm, loadSnapshot, setupMultisig, fundVaultUsdc, runVaultTx, innerReport, fail, tokenAmount, BUFFER_MAX } from "./harness.mjs";

const disc = (name) => crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const optU64 = (v) => (v === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(v)]));
const optBool = (v) => (v === null ? Buffer.from([0]) : Buffer.from([1, v ? 1 : 0]));
const w = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const SIDE_SHORT = 2; // IDL Side { None, Long, Short }

const positionPda = (owner, custody, coll, side) => PublicKey.findProgramAddressSync(
  [Buffer.from("position"), owner.toBuffer(), JUP.pool.toBuffer(), custody.toBuffer(), coll.toBuffer(), Buffer.from([side])], JUP.program)[0];
const requestPda = (position, counter, change) => PublicKey.findProgramAddressSync(
  [Buffer.from("position_request"), position.toBuffer(), u64(counter), Buffer.from([change])], JUP.program)[0];

// IDL (on-chain, 59 ixs): createIncreasePositionMarketRequest, 16 accounts; referral optional -> program id = None
function increaseRequest({ owner, fundingAccount, position, positionRequest, positionRequestAta, sizeUsdDelta, collateralTokenDelta, priceSlippage, counter }) {
  const data = Buffer.concat([disc("create_increase_position_market_request"), u64(sizeUsdDelta), u64(collateralTokenDelta), Buffer.from([SIDE_SHORT]), u64(priceSlippage), optU64(null), u64(counter)]);
  return new TransactionInstruction({ programId: JUP.program, data, keys: [
    w(owner, true), w(fundingAccount), r(JUP.perpetuals), r(JUP.pool), w(position), w(positionRequest), w(positionRequestAta),
    r(JUP.custodySol), r(JUP.custodyUsdc), r(USDC), r(JUP.program), r(TOKEN), r(ATA), r(SYSTEM), r(JUP.eventAuthority), r(JUP.program)] });
}
function decreaseRequest({ owner, receivingAccount, position, positionRequest, positionRequestAta, priceSlippage, counter }) {
  const data = Buffer.concat([disc("create_decrease_position_market_request"), u64(0), u64(0), u64(priceSlippage), optU64(null), optBool(true), u64(counter)]);
  return new TransactionInstruction({ programId: JUP.program, data, keys: [
    w(owner, true), w(receivingAccount), r(JUP.perpetuals), r(JUP.pool), r(position), w(positionRequest), w(positionRequestAta),
    r(JUP.custodySol), r(JUP.custodyUsdc), r(USDC), r(JUP.program), r(TOKEN), r(ATA), r(SYSTEM), r(JUP.eventAuthority), r(JUP.program)] });
}
// Position (IDL): disc 8 | owner 8 | pool 40 | custody 72 | collateralCustody 104 | openTime 136 | updateTime 144 | side 152 |
// price 153 | sizeUsd 161 | collateralUsd 169 | realisedPnlUsd 177 | cumulativeInterestSnapshot 185 | lockedAmount 201 | bump 209
const parsePosition = (b) => ({ owner: new PublicKey(b.subarray(8, 40)).toBase58(), side: b[152], price: b.readBigUInt64LE(153), sizeUsd: b.readBigUInt64LE(161), collateralUsd: b.readBigUInt64LE(169), len: b.length });

const snap = loadSnapshot("jupiter");
const svm = makeSvm({ programs: [SQUADS.program, JUP.program], snapshot: snap });
console.log(`LiteSVM: snapshot slot ${snap.slot} (${new Date(snap.blockTime * 1000).toISOString()}), ${svm.featuresDeactivated} non-mainnet features deactivated`);
const ms = setupMultisig(svm);
if (!ms.create.ok) { fail(ms.create); process.exit(1); }
const vaultAta = fundVaultUsdc(svm, ms, 11_000_000n);
console.log(`multisig ${ms.multisigPda.toBase58()} vault ${ms.vaultPda.toBase58()} vault USDC ATA ${vaultAta.toBase58()}`);
const results = { method: "LiteSVM 1.6.3 in-process, mainnet binaries + accounts cloned", snapshotSlot: snap.slot, vts: [] };
const SOL_PRICE_USD6 = BigInt(process.env.SOL_PRICE_USD6 ?? "130000000"); // nominal: no oracle account is passed to the request ix

function report(vt, inner, names) {
  const rows = innerReport(vt, inner, names);
  const ex = vt.steps.execute;
  console.log(`\n== ${vt.label}: msg ${vt.msgBytes} B (buffer max ${BUFFER_MAX}); create tx ${vt.steps.create?.size ?? "-"} B inline=${vt.createInlineFits}; execute tx ${ex?.size ?? "-"} B keys=${ex?.keys} CU=${ex?.cu} depth=${ex?.maxDepth} ok=${ex?.ok} outerALT=${!!vt.executeNeedsAlt}`);
  for (const s of ["create", "propose", "approve", "execute"]) if (vt.steps[s] && !vt.steps[s].ok) fail(vt.steps[s]);
  for (const x of rows) console.log(`  ${x.ok ? "OK  " : "FAIL"} ${x.name.padEnd(36)} accts=${x.accounts} data=${x.dataBytes}B cu=${x.cu} depth=${x.depth}${x.err ? " err=" + x.err + " | " + x.errLogs.join(" | ") : ""}`);
  results.vts.push({ label: vt.label, msgBytes: vt.msgBytes, createProposeApproveBytes: vt.createProposeApproveBytes, createInline: vt.createInlineFits, createSize: vt.steps.create?.size, createCu: vt.steps.create?.cu,
    executeSize: ex?.size, executeKeys: ex?.keys, executeCu: ex?.cu, executeOk: ex?.ok, maxDepth: ex?.maxDepth, outerAlt: !!vt.executeNeedsAlt, rows, executeErr: ex?.err ?? null });
  return rows;
}

const position = positionPda(ms.vaultPda, JUP.custodySol, JUP.custodyUsdc, SIDE_SHORT);
// ---- VT-open: createIncreasePositionMarketRequest (SOL short, 10 USDC collateral, $11 size)
const c1 = BigInt(Math.floor(Math.random() * 1e9));
const req1 = requestPda(position, c1, 1);
const req1Ata = getAssociatedTokenAddressSync(USDC, req1, true);
const openInner = [increaseRequest({ owner: ms.vaultPda, fundingAccount: vaultAta, position, positionRequest: req1, positionRequestAta: req1Ata,
  sizeUsdDelta: 11_000_000n, collateralTokenDelta: 10_000_000n, priceSlippage: SOL_PRICE_USD6 * 97n / 100n, counter: c1 })];
const vt1 = await runVaultTx(svm, ms, "VT-open", openInner, { cuLimit: 300_000 });
report(vt1, openInner, ["createIncreasePositionMarketRequest"]);
const p1 = svm.getAccount(position);
console.log(`  position ${position.toBase58()} ${p1 ? JSON.stringify(parsePosition(p1.data), (k, v) => (typeof v === "bigint" ? String(v) : v)) : "absent"}`);
console.log(`  request ${req1.toBase58()} exists=${!!svm.getAccount(req1)} owner=${svm.getAccount(req1)?.owner.toBase58()} escrow USDC=${tokenAmount(svm, req1Ata)} vault USDC=${tokenAmount(svm, vaultAta)}`);
results.openState = { position: position.toBase58(), positionOwnerField: p1 ? parsePosition(p1.data).owner : null, request: req1.toBase58(), escrow: String(tokenAmount(svm, req1Ata)), vaultUsdc: String(tokenAmount(svm, vaultAta)) };

// ---- VT-close: createDecreasePositionMarketRequest(entirePosition) on the state as it stands (keeper has NOT filled)
async function closeAttempt(label) {
  const c2 = BigInt(Math.floor(Math.random() * 1e9));
  const req2 = requestPda(position, c2, 2);
  const req2Ata = getAssociatedTokenAddressSync(USDC, req2, true);
  const inner = [decreaseRequest({ owner: ms.vaultPda, receivingAccount: vaultAta, position, positionRequest: req2, positionRequestAta: req2Ata, priceSlippage: SOL_PRICE_USD6 * 103n / 100n, counter: c2 })];
  const vt = await runVaultTx(svm, ms, label, inner, { cuLimit: 300_000 });
  report(vt, inner, ["createDecreasePositionMarketRequest"]);
  console.log(`  decrease request ${req2.toBase58()} exists=${!!svm.getAccount(req2)}`);
  return vt;
}
await closeAttempt("VT-close (no keeper fill)");

// ---- Workaround (LOCAL ONLY): emulate the keeper's increasePosition4 result on the Position account, as on mainnet after a fill
if (process.argv.includes("--emulate-fill") && p1) {
  const d = Buffer.from(p1.data);
  const now = BigInt(snap.blockTime);
  d.writeBigInt64LE(now, 136); d.writeBigInt64LE(now, 144); d[152] = SIDE_SHORT;
  d.writeBigUInt64LE(SOL_PRICE_USD6, 153); d.writeBigUInt64LE(11_000_000n, 161); d.writeBigUInt64LE(9_990_000n, 169);
  svm.setAccount(position, { ...p1, data: d });
  console.log(`\n  PATCH: position sizeUsd=11000000 collateralUsd=9990000 price=${SOL_PRICE_USD6} side=Short (keeper fill emulated, local only)`);
  results.emulatedFill = true;
  await closeAttempt("VT-close (after emulated keeper fill)");
}
fs.writeFileSync(new URL("../results/jupiter.json", import.meta.url), JSON.stringify(results, (k, v) => (typeof v === "bigint" ? String(v) : v), 1));
