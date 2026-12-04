// Thin adapter over the LiteSVM 1.6.3 native core (bytes API), so web3.js v1 + @sqds/multisig can drive it.
// Reason: LiteSVM 0.8.0 (the last web3.js-v1 wrapper) rejects SBPF v3 ELFs ("invalid account data"); the
// Percolator core and matcher on mainnet are SBPF v3 (e_flags 0x3). 1.6.3 loads them.
import { createRequire } from "node:module";
import { PublicKey, Transaction } from "@solana/web3.js";
const require = createRequire(import.meta.url);
const native = require("litesvm1/dist/internal.js");
export const { FeatureSet, Clock } = native;

export class Svm {
  constructor(inner) { this.inner = inner; }
  static build(featureSet) {
    const s = native.LiteSvm.default();
    s.setFeatureSet(featureSet);
    s.setBuiltins();
    s.setLamports(10n ** 18n);
    s.setSysvars();
    s.setPrecompiles();
    s.setDefaultPrograms();
    s.setSigverify(true);
    s.setBlockhashCheck(true);
    s.setTransactionHistory(0n);
    return new Svm(s);
  }
  addProgramFromFile(id, path) { this.inner.addProgramFromFile(id.toBytes(), path); }
  setAccount(pk, a) {
    this.inner.setAccount(pk.toBytes(), new native.Account(BigInt(a.lamports), Uint8Array.from(a.data), new PublicKey(a.owner).toBytes(), !!a.executable, 0n));
  }
  getAccount(pk) {
    const a = this.inner.getAccount(pk.toBytes());
    if (!a || a.lamports() === 0n) return null;
    return { lamports: a.lamports(), data: Buffer.from(a.data()), owner: new PublicKey(a.owner()), executable: a.executable() };
  }
  airdrop(pk, lamports) {
    const r = this.inner.airdrop(pk.toBytes(), BigInt(lamports));
    if (r && typeof r.err === "function") throw new Error(`airdrop failed: ${r.toString()}`);
  }
  minimumBalanceForRentExemption(n) { return this.inner.minimumBalanceForRentExemption(BigInt(n)); }
  latestBlockhash() { return this.inner.latestBlockhash(); }
  expireBlockhash() { this.inner.expireBlockhash(); }
  getClock() { return this.inner.getClock(); }
  setClock(c) { this.inner.setClock(c); }
  sendTransaction(tx) {
    const bytes = tx.serialize();
    return tx instanceof Transaction ? this.inner.sendLegacyTransaction(bytes) : this.inner.sendVersionedTransaction(bytes);
  }
}
