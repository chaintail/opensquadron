// LiteSVM harness: mainnet programs + mainnet feature set + cloned accounts, Squads v4 full path, metrics.
import fs from "node:fs";
import path from "node:path";
import bs58 from "bs58";
import { Svm, FeatureSet, Clock } from "./svm.mjs";
import {
  PublicKey, Keypair, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram,
  AddressLookupTableProgram, AddressLookupTableAccount, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { SQUADS, USDC } from "./addresses.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const CACHE = path.join(ROOT, "cache");
export const PACKET = 1232;
export const BUFFER_MAX = 10128;

export function loadSnapshot(name) {
  return JSON.parse(fs.readFileSync(path.join(CACHE, "snapshots", `${name}.json`)));
}

export function makeSvm({ programs, snapshot, clockSkewSec = 1 }) {
  const fsMain = FeatureSet.allEnabled();
  const status = JSON.parse(fs.readFileSync(path.join(CACHE, "features.json")));
  let off = 0;
  for (const [id, slot] of Object.entries(status)) if (slot === null) { fsMain.deactivate(bs58.decode(id)); off++; }
  const svm = Svm.build(fsMain);
  for (const id of programs) svm.addProgramFromFile(id, path.join(CACHE, "programs", `${id.toBase58()}.so`));
  for (const [k, a] of Object.entries(snapshot.accounts)) {
    svm.setAccount(new PublicKey(k), {
      lamports: a.lamports, data: Buffer.from(a.data, "base64"), owner: new PublicKey(a.owner), executable: a.executable, rentEpoch: 0,
    });
  }
  const slot = BigInt(snapshot.slot) + 1n;
  const c = svm.getClock();
  svm.setClock(new Clock(slot, c.epochStartTimestamp, slot / 432000n, slot / 432000n + 1n, BigInt(snapshot.blockTime + clockSkewSec)));
  svm.featuresDeactivated = off;
  return svm;
}

export function advance(svm, { slots = 1n, secs = 0n } = {}) {
  const c = svm.getClock();
  svm.setClock(new Clock(c.slot + slots, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + secs));
  svm.expireBlockhash();
}

// Connection shim for @sqds/multisig builders (reads LiteSVM state).
export function shimConnection(svm) {
  const toInfo = (a) => a && { data: Buffer.from(a.data), owner: new PublicKey(a.owner), lamports: Number(a.lamports), executable: a.executable, rentEpoch: 0 };
  return {
    getAccountInfo: async (k) => toInfo(svm.getAccount(k)),
    getAccountInfoAndContext: async (k) => ({ context: { slot: 0 }, value: toInfo(svm.getAccount(k)) }),
    getAddressLookupTable: async (k) => {
      const a = svm.getAccount(k);
      return { context: { slot: 0 }, value: a ? new AddressLookupTableAccount({ key: k, state: AddressLookupTableAccount.deserialize(Buffer.from(a.data)) }) : null };
    },
  };
}

// ---------------------------------------------------------------- tx size (works for oversized txs too)
const sv = (n) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);
export function v0Size(payer, ixs, alts = []) {
  const m = new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: ixs }).compileToV0Message(alts);
  let n = 1 + 3 + sv(m.staticAccountKeys.length) + 32 * m.staticAccountKeys.length + 32 + sv(m.compiledInstructions.length);
  for (const ci of m.compiledInstructions) n += 1 + sv(ci.accountKeyIndexes.length) + ci.accountKeyIndexes.length + sv(ci.data.length) + ci.data.length;
  n += sv(m.addressTableLookups.length);
  for (const l of m.addressTableLookups) n += 32 + sv(l.writableIndexes.length) + l.writableIndexes.length + sv(l.readonlyIndexes.length) + l.readonlyIndexes.length;
  const sigs = m.header.numRequiredSignatures;
  const loaded = m.addressTableLookups.reduce((s, l) => s + l.writableIndexes.length + l.readonlyIndexes.length, 0);
  return { bytes: sv(sigs) + 64 * sigs + n, staticKeys: m.staticAccountKeys.length, totalKeys: m.staticAccountKeys.length + loaded, message: m };
}

// ---------------------------------------------------------------- send + log parsing
export function parseLogs(logs) {
  // Returns top-level and depth-2 invocations with CU, result and max nested depth under each.
  const stack = [];
  const calls = [];
  let maxDepth = 0;
  for (const l of logs) {
    let m;
    if ((m = l.match(/^Program (\w+) invoke \[(\d+)\]$/))) {
      const d = +m[2];
      maxDepth = Math.max(maxDepth, d);
      const node = { program: m[1], depth: d, maxDepth: d, cu: null, ok: null, err: null, logs: [], root: stack[0]?.program ?? null };
      for (const s of stack) s.maxDepth = Math.max(s.maxDepth, d);
      if (d <= 2) calls.push(node);
      stack.push(node);
    } else if ((m = l.match(/^Program (\w+) consumed (\d+) of (\d+) compute units$/))) {
      const top = stack[stack.length - 1];
      if (top) top.cu = +m[2];
    } else if ((m = l.match(/^Program (\w+) success$/))) {
      const top = stack.pop(); if (top) top.ok = true;
    } else if ((m = l.match(/^Program (\w+) failed: (.*)$/))) {
      const top = stack.pop(); if (top) { top.ok = false; top.err = m[2]; }
    } else if (stack.length) {
      stack[stack.length - 1].logs.push(l);
    }
  }
  return { calls, maxDepth };
}

export function send(svm, tx, label) {
  let size = null;
  try { size = tx.serialize().length; } catch (e) { return { label, ok: false, err: `serialize: ${e.message}`, size: null, cu: 0, logs: [] }; }
  const r = svm.sendTransaction(tx);
  const failed = typeof r.err === "function";
  const meta = failed ? r.meta() : r;
  const logs = meta.logs();
  const res = { label, ok: !failed, err: failed ? String(r.toString()).slice(0, 400) : null, size, cu: Number(meta.computeUnitsConsumed()), logs, ...parseLogs(logs) };
  return res;
}

export function sendV0(svm, payer, signers, ixs, label, alts = []) {
  const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: svm.latestBlockhash(), instructions: ixs }).compileToV0Message(alts);
  const tx = new VersionedTransaction(msg);
  tx.sign(signers);
  const est = v0Size(payer.publicKey, ixs, alts);
  if (est.bytes > PACKET) return { label, ok: false, err: `tx too large: ${est.bytes} B > ${PACKET}`, size: est.bytes, keys: est.totalKeys, cu: 0, logs: [] };
  const r = send(svm, tx, label);
  r.keys = est.totalKeys;
  return r;
}

export function fail(r) {
  if (r.ok) return;
  const i = r.logs.findIndex((l) => /failed|Error|error/.test(l));
  console.log(`FAIL ${r.label}: ${r.err}`);
  console.log(r.logs.slice(Math.max(0, i - 12), i + 4).map((l) => "   | " + l).join("\n"));
}

// ---------------------------------------------------------------- Squads v4 full path
export function setupMultisig(svm) {
  const member = Keypair.generate();
  const createKey = Keypair.generate();
  svm.airdrop(member.publicKey, BigInt(5 * LAMPORTS_PER_SOL));
  const cfg = svm.getAccount(SQUADS.programConfig);
  const treasury = new PublicKey(Buffer.from(cfg.data).subarray(8 + 32 + 8, 8 + 32 + 8 + 32));
  const fee = Buffer.from(cfg.data).readBigUInt64LE(8 + 32);
  if (!svm.getAccount(treasury)) svm.airdrop(treasury, 1_000_000_000n);
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [vaultPda] = multisig.getVaultPda({ multisigPda, index: 0 });
  const ix = multisig.instructions.multisigCreateV2({
    treasury, createKey: createKey.publicKey, creator: member.publicKey, multisigPda, configAuthority: null, threshold: 1,
    members: [{ key: member.publicKey, permissions: multisig.types.Permissions.all() }], timeLock: 0, rentCollector: member.publicKey, memo: undefined,
  });
  const r = sendV0(svm, member, [member, createKey], [ix], "multisig_create_v2");
  return { member, multisigPda, vaultPda, treasury, fee, create: r, index: 0n };
}

export function fundVaultUsdc(svm, ms, amount) {
  svm.airdrop(ms.vaultPda, 100_000_000n); // 0.1 SOL, local only
  const ata = getAssociatedTokenAddressSync(USDC, ms.vaultPda, true);
  const r = sendV0(svm, ms.member, [ms.member], [createAssociatedTokenAccountIdempotentInstruction(ms.member.publicKey, ata, ms.vaultPda, USDC)], "create vault USDC ATA");
  if (!r.ok) { fail(r); throw new Error("ATA create failed"); }
  const a = svm.getAccount(ata);
  const d = Buffer.from(a.data);
  d.writeBigUInt64LE(BigInt(amount), 64); // local balance injection (no real funds)
  svm.setAccount(ata, { ...a, data: d });
  return ata;
}

export function tokenAmount(svm, ata) {
  const a = svm.getAccount(ata);
  return a ? Buffer.from(a.data).readBigUInt64LE(64) : null;
}

export function nextTxPda(ms) {
  const idx = ms.index + 1n;
  const [transactionPda] = multisig.getTransactionPda({ multisigPda: ms.multisigPda, index: idx });
  return { idx, transactionPda, ephemeral: (i) => multisig.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: i })[0] };
}

/**
 * Wrap `inner` as a Squads vault transaction and run create -> proposal_create -> approve -> execute.
 * `outerPre(svm)` returns permissionless instructions evaluated at execute time (e.g. Percolator RefreshLeg).
 */
export async function runVaultTx(svm, ms, label, inner, { ephemeralSigners = 0, outerPre = () => [], cuLimit = 400_000, innerAlts = [] } = {}) {
  const { idx, transactionPda } = nextTxPda(ms);
  const msg = new TransactionMessage({ payerKey: ms.vaultPda, recentBlockhash: PublicKey.default.toBase58(), instructions: inner });
  const msgBytes = multisig.utils.transactionMessageToMultisigTransactionMessageBytes({ message: msg, addressLookupTableAccounts: innerAlts, vaultPda: ms.vaultPda }).length;
  const out = { label, idx, msgBytes, steps: {} };

  const createIx = multisig.instructions.vaultTransactionCreate({
    multisigPda: ms.multisigPda, transactionIndex: idx, creator: ms.member.publicKey, rentPayer: ms.member.publicKey, vaultIndex: 0,
    ephemeralSigners, transactionMessage: msg, addressLookupTableAccounts: innerAlts,
  });
  const cb = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
  out.createProposeApproveBytes = v0Size(ms.member.publicKey, [cb, createIx,
    multisig.instructions.proposalCreate({ multisigPda: ms.multisigPda, transactionIndex: idx, creator: ms.member.publicKey, rentPayer: ms.member.publicKey }),
    multisig.instructions.proposalApprove({ multisigPda: ms.multisigPda, transactionIndex: idx, member: ms.member.publicKey })]).bytes;
  out.steps.create = sendV0(svm, ms.member, [ms.member], [cb, createIx], `${label}: vault_transaction_create`);
  if (!out.steps.create.ok) {
    out.createInlineFits = false;
    // Fallback: transaction buffer path (create + extend chunks, then create_from_buffer).
    out.steps.create = await createViaBuffer(svm, ms, idx, msg, ephemeralSigners, innerAlts, label);
    out.bufferUsed = true;
  } else out.createInlineFits = true;
  if (!out.steps.create.ok) return out;
  ms.index = idx;
  advance(svm);
  out.steps.propose = sendV0(svm, ms.member, [ms.member], [
    multisig.instructions.proposalCreate({ multisigPda: ms.multisigPda, transactionIndex: idx, creator: ms.member.publicKey, rentPayer: ms.member.publicKey }),
  ], `${label}: proposal_create`);
  advance(svm);
  out.steps.approve = sendV0(svm, ms.member, [ms.member], [
    multisig.instructions.proposalApprove({ multisigPda: ms.multisigPda, transactionIndex: idx, member: ms.member.publicKey }),
  ], `${label}: proposal_approve`);
  advance(svm);
  const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
    connection: shimConnection(svm), multisigPda: ms.multisigPda, transactionIndex: idx, member: ms.member.publicKey,
  });
  const outer = [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...outerPre(svm), instruction];
  out.executeAccounts = instruction.keys.length;
  out.steps.execute = sendV0(svm, ms.member, [ms.member], outer, `${label}: vault_transaction_execute`, lookupTableAccounts);
  if (!out.steps.execute.ok && /too large/.test(out.steps.execute.err ?? "")) {
    out.executeNeedsAlt = true;
    const alt = makeAlt(svm, ms.member, outer.flatMap((i) => [i.programId, ...i.keys.map((k) => k.pubkey)]).filter((k) => !k.equals(ms.member.publicKey)));
    out.steps.execute = sendV0(svm, ms.member, [ms.member], outer, `${label}: vault_transaction_execute (outer ALT)`, [...lookupTableAccounts, alt]);
  }
  advance(svm);
  return out;
}

// Outer-transaction ALT, created for real in the SVM (authority = member).
export function makeAlt(svm, payer, keys) {
  const uniq = [...new Map(keys.map((k) => [k.toBase58(), k])).values()];
  const slot = svm.getClock().slot - 1n;
  const [createIx, alt] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
  let r = sendV0(svm, payer, [payer], [createIx], "alt create");
  if (!r.ok) { fail(r); throw new Error("ALT create failed"); }
  for (let i = 0; i < uniq.length; i += 20) {
    advance(svm, { slots: 0n });
    r = sendV0(svm, payer, [payer], [AddressLookupTableProgram.extendLookupTable({ lookupTable: alt, authority: payer.publicKey, payer: payer.publicKey, addresses: uniq.slice(i, i + 20) })], "alt extend");
    if (!r.ok) { fail(r); throw new Error("ALT extend failed"); }
  }
  advance(svm, { slots: 2n });
  const a = svm.getAccount(alt);
  return new AddressLookupTableAccount({ key: alt, state: AddressLookupTableAccount.deserialize(Buffer.from(a.data)) });
}

async function createViaBuffer(svm, ms, idx, msg, ephemeralSigners, innerAlts, label) {
  if (!multisig.instructions.transactionBufferCreate) return { label: `${label}: buffer`, ok: false, err: "SDK has no transactionBufferCreate", logs: [] };
  throw new Error("buffer path not implemented yet");
}

// Per inner instruction: match depth-2 invocations (Squads CPIs) to the inner instructions in order.
export function innerReport(vt, inner, names) {
  const ex = vt.steps.execute;
  const rows = [];
  if (!ex) return rows;
  const d2 = ex.calls.filter((c) => c.depth === 2 && c.root === SQUADS.program.toBase58());
  inner.forEach((ix, i) => {
    const c = d2[i] ?? null;
    rows.push({
      name: names[i], program: ix.programId.toBase58(), accounts: new Set(ix.keys.map((k) => k.pubkey.toBase58())).size,
      dataBytes: ix.data.length, ok: c ? c.ok : false, cu: c ? c.cu : null, depth: c ? c.maxDepth : null,
      err: c && !c.ok ? c.err : (c ? null : "not reached"), errLogs: c && !c.ok ? c.logs.slice(-4) : [],
    });
  });
  return rows;
}
