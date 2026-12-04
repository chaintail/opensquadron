/**
 * Development builds: the sign sheet's local chain with one more behaviour, the one this screen
 * needs. A close that the chain receives removes the proposal and transaction accounts, as the
 * program does, so a second read finds nothing to reclaim. The local chain itself is not touched.
 */
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Address, ReadOptions, Rpc, Sig, VerifiedRead } from "@opensquadron/contracts";
import { proposalPda, sha256Hex, squadsInstructionName, SQUADS_PROGRAM_ID, transactionPda } from "@opensquadron/txcheck";

/** The accounts a Squads close names: multisig, proposal, transaction, rent collector. */
function closedBy(txB64: string): Address[] {
  const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(txB64), (c) => c.charCodeAt(0)));
  const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
  const out: Address[] = [];
  for (const ix of tx.message.compiledInstructions) {
    if (keys[ix.programIdIndex] !== SQUADS_PROGRAM_ID) continue;
    const name = squadsInstructionName(ix.data);
    if (name !== "vault_transaction_accounts_close" && name !== "config_transaction_accounts_close") continue;
    for (const slot of [1, 2]) {
      const key = keys[ix.accountKeyIndexes[slot] ?? -1];
      if (key) out.push(key);
    }
  }
  return out;
}

const enc = new TextEncoder();

function seedIndex(index: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, index, true);
  return out;
}

/**
 * The local chain writes bump 255 into every proposal and transaction account, which is the
 * canonical bump for about half of the addresses. The close builder checks the stored bump against
 * the derived one, so this wrapper writes the canonical bump at its offset: byte 57 of a Proposal
 * (8 discriminator, 32 multisig, 8 index, 9 status) and byte 80 of a VaultTransaction (8, 32
 * multisig, 32 creator, 8 index). It also checks its seeds against txcheck's own derivation.
 */
function canonicalBumps(multisig: Address, last: number): Map<Address, { offset: number; bump: number }> {
  const program = new PublicKey(SQUADS_PROGRAM_ID);
  const base = [enc.encode("multisig"), new PublicKey(multisig).toBytes(), enc.encode("transaction")];
  const out = new Map<Address, { offset: number; bump: number }>();
  for (let i = 1; i <= last; i++) {
    const index = BigInt(i);
    const [t, tBump] = PublicKey.findProgramAddressSync([...base, seedIndex(index)], program);
    const [p, pBump] = PublicKey.findProgramAddressSync([...base, seedIndex(index), enc.encode("proposal")], program);
    if (t.toBase58() !== transactionPda(multisig, index) || p.toBase58() !== proposalPda(multisig, index)) throw new Error("The seeds differ from txcheck's derivation");
    out.set(t.toBase58(), { offset: 80, bump: tBump });
    out.set(p.toBase58(), { offset: 57, bump: pBump });
  }
  return out;
}

export class ClosingRpc implements Rpc {
  readonly #inner: Rpc;
  readonly #bumps: Map<Address, { offset: number; bump: number }>;
  readonly closed = new Set<Address>();
  constructor(inner: Rpc, multisig: Address, last = 32) {
    this.#inner = inner;
    this.#bumps = canonicalBumps(multisig, last);
  }
  get endpoint(): string {
    return this.#inner.endpoint;
  }
  #visible(info: AccountInfo | null): AccountInfo | null {
    if (!info || this.closed.has(info.address)) return null;
    const fix = this.#bumps.get(info.address);
    if (!fix) return info;
    const data = Uint8Array.from(atob(info.dataB64), (ch) => ch.charCodeAt(0));
    data[fix.offset] = fix.bump;
    let s = "";
    for (const b of data) s += String.fromCharCode(b);
    return { ...info, dataB64: btoa(s) };
  }
  async getAccount(address: Address, o?: ReadOptions) {
    return this.#visible(await this.#inner.getAccount(address, o));
  }
  async getAccounts(addresses: Address[], o?: ReadOptions) {
    return (await this.#inner.getAccounts(addresses, o)).map((i) => this.#visible(i));
  }
  async readVerified(addresses: Address[], o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
    const r = await this.#inner.readVerified(addresses, o);
    const accounts = r.accounts.map((i) => this.#visible(i));
    // The receipt hashes an existence tag (1 present, 0 absent) followed by the data; it follows what is returned.
    const receipts = r.read.accounts.map((a, k) => {
      const info = accounts[k];
      if (!info) return { ...a, dataHash: sha256Hex(Uint8Array.of(0)) };
      const data = Uint8Array.from(atob(info.dataB64), (ch) => ch.charCodeAt(0));
      const tagged = new Uint8Array(data.length + 1);
      tagged[0] = 1;
      tagged.set(data, 1);
      return { ...a, dataHash: sha256Hex(tagged) };
    });
    return { read: { ...r.read, accounts: receipts }, accounts };
  }
  getProgramAccounts: Rpc["getProgramAccounts"] = (...a) => this.#inner.getProgramAccounts(...a);
  getLatestBlockhash: Rpc["getLatestBlockhash"] = (...a) => this.#inner.getLatestBlockhash(...a);
  simulate: Rpc["simulate"] = (...a) => this.#inner.simulate(...a);
  getSignatureStatuses: Rpc["getSignatureStatuses"] = (...a) => this.#inner.getSignatureStatuses(...a);
  async send(txB64: string, o?: Parameters<Rpc["send"]>[1]): Promise<Sig> {
    const sig = await this.#inner.send(txB64, o);
    for (const a of closedBy(txB64)) this.closed.add(a);
    return sig;
  }
}
