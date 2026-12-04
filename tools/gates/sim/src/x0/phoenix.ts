// G-X0: Phoenix perps (Eternal + Ember, mainnet binaries) under a Squads v4 vault, by CPI, in LiteSVM 1.6.3.
//
// Exchange state is synthetic and local: the Rise SDK 0.12.1 localnet fixture (test-fixtures/default-localnet.json)
// is replayed instruction by instruction against the mainnet binaries. That fixture uses the mainnet program ids and
// the mainnet global-config address, creates its own exchange (admin = the fixture payer), fake USDC, BTC/ETH/SOL
// markets, oracle prices, makers and splines. The vault's trader account is then created locally with
// RegisterTrader (authority = vault PDA, a non-signer) and its trading capabilities switched on by the local admin.
// Phoenix's onboarding API, its onboarder key and SetTraderCapabilitiesDelegated are NOT exercised.
//
// Then, each as its own Squads vault transaction (create -> proposal -> approve -> vault_transaction_execute):
//   VT-deposit : create Phoenix-token ATA (vault pays), EmberDeposit, DepositFunds
//   VT-open    : PlaceMarketOrder SOL ask (IOC, cross subaccount 0)
//   VT-close   : PlaceMarketOrder SOL bid, ReduceOnly
//   VT-withdraw: SPL approve(Phoenix ATA -> Ember state), WithdrawFunds, EmberWithdraw
// Instructions are built with the Rise SDK's own builders (@ellipsis-labs/rise 0.12.1, installed under cache/x0-sdk).
//
// Usage (from the harness root):
//   mkdir -p cache/x0-sdk && npm --prefix cache/x0-sdk install --ignore-scripts @ellipsis-labs/rise@0.12.1
//   npx tsx src/x0/dump.ts        # Eternal, Ember, Hawkeye ELFs from mainnet ProgramData (read-only RPC, cached)
//   npx tsx src/x0/phoenix.ts     # -> results/x0.json
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  PublicKey, Keypair, TransactionInstruction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createApproveInstruction,
  createMintToInstruction,
} from "@solana/spl-token";
// @ts-ignore harness modules (plain ESM)
import { Svm, FeatureSet, Clock } from "../svm.mjs";
// @ts-ignore
import { SQUADS } from "../addresses.mjs";
// @ts-ignore
import { loadSnapshot, setupMultisig, runVaultTx, innerReport, sendV0, fail, tokenAmount, advance, BUFFER_MAX, PACKET } from "../harness.mjs";
import { PHX } from "./addresses.ts";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const CACHE = path.join(ROOT, "cache");
const SDK_DIR = path.join(CACHE, "x0-sdk/node_modules/@ellipsis-labs/rise");
const sdk: any = await import(pathToFileURL(path.join(SDK_DIR, "dist/index.js")).href);
const sdkVersion = JSON.parse(fs.readFileSync(path.join(SDK_DIR, "package.json"), "utf8")).version;
const FIXTURE_PATH = path.join(SDK_DIR, "test-fixtures/default-localnet.json");
const fx = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8"));
const fixtureSha256 = crypto.createHash("sha256").update(fs.readFileSync(FIXTURE_PATH)).digest("hex");
const programMeta = JSON.parse(fs.readFileSync(path.join(CACHE, "programs/x0-phoenix-meta.json"), "utf8"));

const log = (...a: unknown[]) => console.log(...a);
const big = (_k: string, v: unknown) => (typeof v === "bigint" ? String(v) : v);
const pk = (s: string) => new PublicKey(s);

// ---------------------------------------------------------------- SVM: mainnet feature set + programs
function buildSvm() {
  const fsMain = FeatureSet.allEnabled();
  const status = JSON.parse(fs.readFileSync(path.join(CACHE, "features.json"), "utf8"));
  let off = 0;
  for (const [id, slot] of Object.entries(status)) if (slot === null) { fsMain.deactivate(new PublicKey(id).toBytes()); off++; }
  const svm = Svm.build(fsMain);
  for (const id of [SQUADS.program, PHX.eternal, PHX.ember, PHX.hawkeye]) svm.addProgramFromFile(id, path.join(CACHE, "programs", `${id.toBase58()}.so`));
  // Squads ProgramConfig (mainnet account, cached by the P0 run)
  const perc = loadSnapshot("percolator");
  const cfg = perc.accounts[SQUADS.programConfig.toBase58()];
  svm.setAccount(SQUADS.programConfig, { lamports: cfg.lamports, data: Buffer.from(cfg.data, "base64"), owner: pk(cfg.owner), executable: false });
  // The Rise fixture assumes a slot-0 baseline (its LiteSVM helper warps to slot 0, then 200 before tests).
  const c = svm.getClock();
  svm.setClock(new Clock(0n, c.epochStartTimestamp, 0n, 1n, c.unixTimestamp));
  return { svm, featuresDeactivated: off };
}
function warpTo(svm: any, slot: bigint) {
  const c = svm.getClock();
  svm.setClock(new Clock(slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp));
  svm.expireBlockhash();
}

// ---------------------------------------------------------------- Kit instruction (SDK) -> web3.js v1
function toWeb3(ix: any): TransactionInstruction {
  return new TransactionInstruction({
    programId: pk(ix.programAddress),
    keys: ix.accounts.map((a: any) => ({ pubkey: pk(a.address), isSigner: a.role >= 2, isWritable: (a.role & 1) === 1 })),
    data: Buffer.from(ix.data),
  });
}
function fixtureIx(i: any, subst: Record<string, string> = {}): TransactionInstruction {
  const s = (k: string) => subst[k] ?? k;
  return new TransactionInstruction({
    programId: pk(i.programId),
    keys: i.accounts.map((a: any) => ({ pubkey: pk(s(a.pubkey)), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(i.dataBase64, "base64"),
  });
}

// ---------------------------------------------------------------- error meaning (SDK program metadata)
function errorMeaning(r: any, outerProgramIds: string[]) {
  if (!r || r.ok) return null;
  const m = /InstructionError\((\d+), Custom\((\d+)\)\)|Custom\((\d+)\)/.exec(r.err ?? "");
  const idx = m ? Number(m[1] ?? outerProgramIds.length - 1) : outerProgramIds.length - 1;
  const code = m ? Number(m[2] ?? m[3]) : null;
  let parsed: any = null;
  try {
    parsed = sdk.parseTransactionError({
      instructions: outerProgramIds.map((p) => ({ programAddress: p })),
      error: code !== null ? { InstructionError: [idx, { Custom: code }] } : null,
      logs: r.logs,
    });
  } catch (e: any) { parsed = { parseError: e.message }; }
  const f = parsed?.failure;
  const reason = [...(r.logs ?? [])].reverse().map((l: string) => /^Program (\w+) failed: (.*)$/.exec(l)).find(Boolean);
  return { raw: String(r.err ?? "").slice(0, 160), code, program: f?.instruction?.programName ?? reason?.[1] ?? null, name: f?.errorName ?? null, message: f?.message ?? reason?.[2] ?? null };
}

// ================================================================ run
const { svm, featuresDeactivated } = buildSvm();
log(`LiteSVM 1.6.3; ${featuresDeactivated} non-mainnet features deactivated; Rise SDK ${sdkVersion}; fixture sha256 ${fixtureSha256.slice(0, 16)}`);

// Fixture signers: ed25519 keypair_from_seed(sha256(`${keypairBaseSeed}-${seed}`))
const kp: Record<string, Keypair> = {};
const bySigner: Record<string, Keypair> = {};
for (const s of fx.signers) {
  const k = Keypair.fromSeed(crypto.createHash("sha256").update(`${fx.keypairBaseSeed}-${s.seed}`).digest());
  if (k.publicKey.toBase58() !== s.pubkey) throw new Error(`fixture signer ${s.name} derivation mismatch`);
  kp[s.seed] = k; bySigner[s.pubkey] = k;
  if (s.initialLamports > 0) svm.airdrop(k.publicKey, BigInt(s.initialLamports));
}
const payer = kp["payer"];

function sendFixture(ixs: TransactionInstruction[], feePayer: Keypair, label: string) {
  const signers = [feePayer];
  for (const ix of ixs) for (const k of ix.keys) if (k.isSigner && !signers.some((s) => s.publicKey.equals(k.pubkey))) {
    const s = bySigner[k.pubkey.toBase58()];
    if (!s) throw new Error(`${label}: no fixture signer for ${k.pubkey.toBase58()}`);
    signers.push(s);
  }
  svm.expireBlockhash();
  return sendV0(svm, feePayer, signers, ixs, label);
}

// ---- 1. replay the fixture setup (synthetic exchange)
const setupLog: any[] = [];
for (const t of fx.setupTransactions) {
  const feeSeed = t.signerSeeds.includes("payer") ? "payer" : t.signerSeeds[0];
  for (const i of t.instructions) {
    const r = sendFixture([fixtureIx(i)], kp[feeSeed], `${t.name}:${i.name}`);
    setupLog.push({ step: `${t.name}:${i.name}`, ok: r.ok, cu: r.cu, err: r.ok ? null : r.err });
    if (!r.ok) { fail(r); log(`SETUP FAILED at ${t.name}:${i.name}`); }
  }
}
const setupOk = setupLog.every((s) => s.ok);
log(`fixture setup: ${setupLog.filter((s) => s.ok).length}/${setupLog.length} instructions OK`);
warpTo(svm, 200n);

const A = fx.addresses;
const fakeUsdc = pk(fx.mints.find((m: any) => m.name === "fakeUsdc").pubkey);
const phxMint = pk(fx.mints.find((m: any) => m.name === "phoenixCollateral").pubkey);
const SOL = fx.markets.find((m: any) => m.symbol === "SOL");
const taker0 = fx.actors.find((a: any) => a.name === "taker0");
const gti: string[] = A.globalTraderIndex, atb: string[] = A.activeTraderBuffer;

const results: any = {
  gate: "G-X0",
  date: new Date().toISOString(),
  scope: "Local simulation only (LiteSVM 1.6.3, in-process). Tests whether Phoenix Eternal and Ember trading instructions accept a Squads v4 vault PDA authority that signs by CPI (invoke_signed inside vault_transaction_execute). Onboarding is not exercised: no Phoenix API, no Phoenix onboarder key, no SetTraderCapabilitiesDelegated, no check of whether Phoenix will register an off-curve authority on mainnet (that is G-X1a).",
  programs: programMeta,
  squads: { program: SQUADS.program.toBase58(), source: "mainnet ProgramData dump (cache/programs), as in P0" },
  sdk: { package: "@ellipsis-labs/rise", version: sdkVersion, builders: ["buildEmberDepositIxResolved", "buildDepositFundsIx", "buildPlaceMarketOrderIx", "buildWithdrawFundsIx", "buildEmberWithdrawIxResolved", "getPhoenixTraderSubaccountAddress", "orderPriceUsdToTicksWithMarketParams"] },
  state: {
    kind: "synthetic local exchange",
    source: `Rise SDK ${sdkVersion} localnet fixture test-fixtures/default-localnet.json (sha256 ${fixtureSha256}), replayed against the mainnet Eternal/Ember binaries. Same program ids and global-config address as mainnet; exchange admin, fake USDC mint, markets, oracle prices, makers and splines are the fixture's, not mainnet's.`,
    featuresDeactivated, setupInstructions: setupLog.length, setupOk, setupFailures: setupLog.filter((s) => !s.ok),
  },
  vts: [] as any[],
};
const writeResults = () => fs.writeFileSync(path.join(ROOT, "results/x0.json"), JSON.stringify(results, big, 1) + "\n");
if (!setupOk) { results.stoppedAt = "fixture setup against mainnet binaries"; writeResults(); process.exit(1); }

// ---- 2. Squads multisig 1-of-1 (harness), vault funded locally
const ms = setupMultisig(svm);
if (!ms.create.ok) { fail(ms.create); throw new Error("multisig_create_v2 failed"); }
const vault: PublicKey = ms.vaultPda;
svm.airdrop(vault, 100_000_000n); // 0.1 SOL, local only (ATA rent paid by the vault inside the vault tx)
const vaultUsdc = getAssociatedTokenAddressSync(fakeUsdc, vault, true);
const vaultPhx = getAssociatedTokenAddressSync(phxMint, vault, true);
const DEPOSIT = 5_000_000n; // 5 USDC (fixture fake USDC, 6 decimals)
{
  const r = sendFixture([
    createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, vaultUsdc, vault, fakeUsdc),
    createMintToInstruction(fakeUsdc, vaultUsdc, payer.publicKey, DEPOSIT),
  ], payer, "vault fake-USDC ATA + mint 5");
  if (!r.ok) { fail(r); throw new Error("vault USDC funding failed"); }
}
log(`multisig ${ms.multisigPda.toBase58()} vault ${vault.toBase58()} (on curve: ${PublicKey.isOnCurve(vault.toBytes())}) USDC ${tokenAmount(svm, vaultUsdc)}`);

// ---- 3. vault trader account, written locally through the program's own RegisterTrader + admin capability grant
const vaultTrader = pk(await sdk.getPhoenixTraderSubaccountAddress({ authority: vault.toBase58(), traderPdaIndex: 0, subaccountIndex: 0 }));
const subst = { [taker0.pubkey]: vault.toBase58(), [taker0.traderAccount]: vaultTrader.toBase58() };
const seedTx = fx.setupTransactions.find((t: any) => t.name === "seedTaker0Collateral");
const regFx = seedTx.instructions.find((i: any) => i.name === "registerTaker0Trader");
const capFx = seedTx.instructions.find((i: any) => i.name === "enableTaker0TraderCapabilities");
const reg = sendFixture([fixtureIx(regFx, subst)], payer, "RegisterTrader(authority = vault)");
const cap = sendFixture([fixtureIx(capFx, subst)], payer, "enable trader capabilities (local admin)");
for (const r of [reg, cap]) if (!r.ok) fail(r);
const ta = svm.getAccount(vaultTrader);
let traderDecoded: any = null;
try { traderDecoded = ta ? sdk.decodeTrader(ta.data) : null; } catch (e: any) { traderDecoded = { decodeError: e.message }; }
const authorityField = traderDecoded?.header?.authority ?? traderDecoded?.authority ?? null;
results.traderAccount = {
  address: vaultTrader.toBase58(), seeds: "[trader, vault, [0, 0]]", exists: !!ta, owner: ta?.owner.toBase58() ?? null, bytes: ta?.data.length ?? null,
  authorityField, authorityEqualsVault: authorityField === vault.toBase58(),
  how: "RegisterTrader from the fixture (payer = fixture payer signs; authority = vault PDA, read-only non-signer), then the fixture's admin capability grant (placeLimitOrder, placeMarketOrder, riskReducingTrade, riskIncreasingTrade, depositCollateral, withdrawCollateral) with the trader account substituted. Same pattern as the fixture's own takers.",
  register: { ok: reg.ok, cu: reg.cu, err: reg.err }, capabilities: { ok: cap.ok, cu: cap.cu, err: cap.err },
};
log(`vault trader ${vaultTrader.toBase58()} exists=${!!ta} owner=${ta?.owner.toBase58()} len=${ta?.data.length} authority=${authorityField} register=${reg.ok} caps=${cap.ok}`);
if (!reg.ok || !cap.ok) { results.stoppedAt = "vault trader registration (local)"; writeResults(); process.exit(1); }

// ---- 4. the four vault transactions
const common = { programAddress: PHX.eternal.toBase58(), logAuthorityAddress: PHX.logAuthority.toBase58(), globalConfigurationAddress: PHX.globalConfig.toBase58() };
const solParams = { tickSize: BigInt(SOL.tickSizeInQuoteLotsPerBaseLot), baseLotsDecimals: SOL.baseLotDecimals };
const LOTS = 1n; // 1 base lot = 10^-baseLotDecimals SOL = 0.01 SOL
const marketIx = (side: number, limitUsd: string, reduceOnly: boolean, coid: bigint) => toWeb3(sdk.buildPlaceMarketOrderIx({
  ...common, trader: vault.toBase58(), traderAccount: vaultTrader.toBase58(), perpAssetMap: A.perpAssetMap,
  orderbook: SOL.orderbook, splineCollection: SOL.spline, activeTraderBuffer: atb, globalTraderIndex: gti,
  orderPacket: {
    side, priceInTicks: sdk.orderPriceUsdToTicksWithMarketParams(limitUsd, solParams, side), numBaseLots: LOTS, numQuoteLots: null,
    minBaseLotsToFill: LOTS, minQuoteLotsToFill: 1n, selfTradeBehavior: sdk.SelfTradeBehavior.Abort, matchLimit: null,
    clientOrderId: coid, lastValidSlot: null, orderFlags: reduceOnly ? sdk.OrderFlags.ReduceOnly : sdk.OrderFlags.None, cancelExisting: false,
  },
}));

const OUTER = [ "ComputeBudget111111111111111111111111111111", SQUADS.program.toBase58() ];
function traderState() {
  const a = svm.getAccount(vaultTrader);
  if (!a) return null;
  try {
    const t = sdk.decodeTrader(a.data);
    return JSON.parse(JSON.stringify(t, big));
  } catch (e: any) { return { decodeError: e.message, bytes: a.data.length }; }
}
async function vt(label: string, inner: TransactionInstruction[], names: string[], cuLimit = 1_400_000) {
  const v = await runVaultTx(svm, ms, label, inner, { cuLimit });
  const rows = innerReport(v, inner, names);
  const ex = v.steps.execute;
  const steps: any = {};
  for (const s of ["create", "propose", "approve", "execute"]) if (v.steps[s]) steps[s] = { ok: v.steps[s].ok, bytes: v.steps[s].size, cu: v.steps[s].cu, err: v.steps[s].ok ? null : v.steps[s].err };
  const entry = {
    label, innerMessageBytes: v.msgBytes, createProposeApproveBytes: v.createProposeApproveBytes, createInline: v.createInlineFits,
    executeOk: ex?.ok ?? false, executeBytes: ex?.size ?? null, executeKeys: ex?.keys ?? null, executeAccounts: v.executeAccounts, executeCu: ex?.cu ?? null,
    maxCpiDepth: ex?.maxDepth ?? null, outerAlt: !!v.executeNeedsAlt, steps,
    instructions: rows.map((x: any) => ({ ...x, result: x.ok ? "OK" : "FAIL" })),
    error: ex && !ex.ok ? errorMeaning(ex, OUTER) : null,
    logTail: ex && !ex.ok ? ex.logs.slice(-14) : undefined,
  };
  log(`\n== ${label}: msg ${v.msgBytes} B; create tx ${steps.create?.bytes} B; execute tx ${entry.executeBytes} B keys=${entry.executeKeys} CU=${entry.executeCu} depth=${entry.maxCpiDepth} ok=${entry.executeOk} ALT=${entry.outerAlt}`);
  for (const s of ["create", "propose", "approve", "execute"]) if (v.steps[s] && !v.steps[s].ok) fail(v.steps[s]);
  for (const x of rows) log(`  ${x.ok ? "OK  " : "FAIL"} ${x.name.padEnd(34)} accts=${x.accounts} data=${x.dataBytes}B cu=${x.cu} depth=${x.depth}${x.err ? " err=" + x.err : ""}`);
  if (entry.error) log(`  error: ${JSON.stringify(entry.error)}`);
  results.vts.push(entry);
  return entry;
}

// Ember accounts exactly as the SDK's resolved builders take them (same mint/account order for deposit and withdraw).
const emberExchange = { exchange: { usdcMint: fakeUsdc.toBase58(), canonicalMint: phxMint.toBase58(), emberState: A.emberState, emberVault: A.emberVault } };
const emberTrader = { authority: vault.toBase58(), usdcTokenAccount: vaultUsdc.toBase58(), phoenixTokenAccount: vaultPhx.toBase58() };

// VT-deposit
const depositInner = [
  createAssociatedTokenAccountIdempotentInstruction(vault, vaultPhx, vault, phxMint),
  toWeb3(sdk.buildEmberDepositIxResolved({ ...emberExchange, trader: emberTrader, amount: DEPOSIT })),
  toWeb3(sdk.buildDepositFundsIx({ ...common, trader: vault.toBase58(), mint: phxMint.toBase58(), traderAccount: vaultTrader.toBase58(),
    traderTokenAccount: vaultPhx.toBase58(), globalVault: A.globalVault, globalTraderIndex: gti, activeTraderBuffer: atb, amount: DEPOSIT })),
];
const d = await vt("VT-deposit", depositInner, ["createATA(Phoenix token, payer = vault)", "EmberDeposit 5 USDC", "DepositFunds 5"]);
results.afterDeposit = { vaultUsdc: tokenAmount(svm, vaultUsdc), vaultPhoenixToken: tokenAmount(svm, vaultPhx), trader: traderState() };

// Controls (top-level, outside Squads): show that Eternal really checks the authority signature on this trader account.
// (a) the member key signs as "trader" for the vault's trader account; (b) the vault is listed but not a signer.
{
  const ctl: any[] = [];
  const base = marketIx(sdk.Side.Ask, "148", false, 9n);
  const asMember = new TransactionInstruction({ programId: base.programId, data: base.data,
    keys: base.keys.map((k) => (k.pubkey.equals(vault) ? { pubkey: ms.member.publicKey, isSigner: true, isWritable: k.isWritable } : k)) });
  const unsigned = new TransactionInstruction({ programId: base.programId, data: base.data,
    keys: base.keys.map((k) => (k.pubkey.equals(vault) ? { ...k, isSigner: false } : k)) });
  for (const [name, ix] of [["member key signs as trader for the vault's trader account", asMember], ["vault listed as trader but not a signer", unsigned]] as const) {
    svm.expireBlockhash();
    const r = sendV0(svm, ms.member, [ms.member], [ix], `control: ${name}`);
    const e = errorMeaning(r, [PHX.eternal.toBase58()]);
    ctl.push({ control: name, ok: r.ok, cu: r.cu, error: e ? { code: e.code, name: e.name, message: e.message } : null, logTail: r.ok ? undefined : r.logs.slice(-4) });
    log(`  control "${name}": ${r.ok ? "UNEXPECTED OK" : "rejected"} ${e ? `${e.code} ${e.name ?? ""} ${e.message ?? ""}` : ""} | ${r.ok ? "" : r.logs.slice(-3).join(" | ").slice(0, 300)}`);
  }
  results.controls = ctl;
}

// VT-open: sell 0.01 SOL at market, limit 1% under the book's best bid (fixture bid 149.5)
const o = await vt("VT-open", [marketIx(sdk.Side.Ask, "148", false, 1n)], ["PlaceMarketOrder SOL ask 1 lot (0.01 SOL)"]);
results.afterOpen = { trader: traderState() };
log(`  after open: collateral ${results.afterOpen.trader?.state?.quoteLotCollateral} positions ${JSON.stringify(results.afterOpen.trader?.positions?.entries ?? null, big).slice(0, 300)}`);

// VT-close: reduce-only buy 0.01 SOL, limit 1% over the best ask (fixture ask 150.5)
const c = await vt("VT-close", [marketIx(sdk.Side.Bid, "152", true, 2n)], ["PlaceMarketOrder SOL bid 1 lot ReduceOnly"]);
results.afterClose = { trader: traderState() };
log(`  after close: collateral ${results.afterClose.trader?.state?.quoteLotCollateral} positions ${results.afterClose.trader?.positions?.len}`);

// VT-withdraw. The fixture sets a withdraw cooldown; the SDK example test warps to slot 351 before withdrawing.
const before = svm.getClock().slot;
if (before < 400n) warpTo(svm, 400n);
results.withdrawWarp = { fromSlot: before, toSlot: svm.getClock().slot, reason: "fixture setWithdrawCooldown (the SDK example deposit/withdraw test warps to slot 351)" };
// Withdraw the exact remaining collateral (quote lots = Phoenix-token atoms: a 5,000,000 deposit shows 5,000,000).
const collateralAfterClose = results.afterClose.trader?.state?.quoteLotCollateral ?? null;
const WITHDRAW = BigInt(process.env.X0_WITHDRAW ?? collateralAfterClose ?? "4900000");
log(`collateral after close ${collateralAfterClose}; withdrawing ${WITHDRAW}`);
const withdrawInner = [
  createApproveInstruction(vaultPhx, PHX.emberState, vault, WITHDRAW),
  toWeb3(sdk.buildWithdrawFundsIx({ ...common, trader: vault.toBase58(), traderAccount: vaultTrader.toBase58(), mint: phxMint.toBase58(), perpAssetMap: A.perpAssetMap,
    destinationTokenAccount: vaultPhx.toBase58(), globalVault: A.globalVault, withdrawQueue: A.withdrawQueue, globalTraderIndex: gti, activeTraderBuffer: atb, amount: WITHDRAW })),
  toWeb3(sdk.buildEmberWithdrawIxResolved({ ...emberExchange, trader: emberTrader, amount: WITHDRAW })),
];
const w = await vt("VT-withdraw", withdrawInner, ["SPL approve(Phoenix ATA -> Ember state)", `WithdrawFunds ${WITHDRAW}`, `EmberWithdraw ${WITHDRAW}`]);
results.afterWithdraw = { vaultUsdc: tokenAmount(svm, vaultUsdc), vaultPhoenixToken: tokenAmount(svm, vaultPhx), trader: traderState() };

results.summary = results.vts.map((v: any) => ({ vt: v.label, executeOk: v.executeOk, executeBytes: v.executeBytes, executeCu: v.executeCu, depth: v.maxCpiDepth,
  instructions: v.instructions.map((x: any) => `${x.result} ${x.name}${x.err ? " (" + x.err + ")" : ""}`) }));
results.limits = { packet: PACKET, bufferMax: BUFFER_MAX, cpiDepthLimit: 5 };
writeResults();
log(`\nwrote results/x0.json; vault USDC after withdraw ${tokenAmount(svm, vaultUsdc)}`);
