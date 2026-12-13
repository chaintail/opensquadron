/**
 * The local chain of development builds: an in-memory `Rpc` that serves real Squads account bytes
 * for the offline squadron, so the sign sheet runs the same reads, builders and `verifyPrepared`
 * as on mainnet. It never reaches a network. Votes and executes it receives change its accounts;
 * a keeper execute starts a settlement that the data overlay reports through `useSettlement`.
 *
 * Tests and browser checks steer it through `globalThis.__opensquadronLocalChain`: an endpoint
 * mismatch, a failing execute simulation, or the keeper outcome.
 */
import { VersionedTransaction } from "@solana/web3.js";
import type {
  AccountInfo, Address, Blockhash, DecodedAction, ProgramAccountFilter, ProposalView, ReadOptions, Rpc, Settlement, Sig,
  RiskFlag, SignatureStatus, SimulateOptions, SimulationResult, SquadronSnapshot, VerifiedRead,
} from "@opensquadron/contracts";
import {
  encodeVaultMessage, ephemeralSignerPda, proposalPda, SQUADS_PROGRAM_ID, sha256Hex, squadsInstructionName, transactionPda, vaultPda,
} from "@opensquadron/txcheck";
import type { TransactionAccount } from "@opensquadron/txcheck";
import type { ClockRead } from "@opensquadron/solana";
import { writeClock, writeMultisig, writeProposal, writeVaultTransaction } from "./accounts.ts";
import type { ProposalState } from "./accounts.ts";
import type { PayloadDecoder } from "../engine.ts";
import { CLOCK_SYSVAR } from "../engine.ts";

export interface LocalScenario {
  /** Opt into an isolated market replay for the browser entry point. */
  market?: "pass" | "stop" | "missing";
  /** The second endpoint answers with different bytes. */
  mismatch?: boolean;
  /** The execute simulation fails. */
  executeFails?: boolean;
  /** How the keeper settles an execute. */
  settlement?: "filled" | "refunded" | "failed";
  /** Neither endpoint answers. */
  down?: boolean;
  /** The read path serves its last good answer, marked stale. */
  stale?: boolean;
  /** What the proposal decodes to changes: a new danger flag on every read from now on. */
  changed?: boolean;
  /** Optional Ed25519 member key replacing the recorded Controller in the local world. */
  signer?: Address;
}

const MEMO_PROGRAM: Address = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const SYSVAR_OWNER: Address = "Sysvar1111111111111111111111111111111111111";
export const LOCAL_ENDPOINTS: [string, string] = ["https://first.local.invalid", "https://second.local.invalid"];

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function hexBytes(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
}

/** A deterministic 64-byte value from a label, for signatures the keeper "sends". */
function sig64(label: string): Sig {
  return base58(hexBytes(sha256Hex(new TextEncoder().encode(`${label}:a`)) + sha256Hex(new TextEncoder().encode(`${label}:b`))));
}

interface ProposalState_ {
  index: bigint;
  status: ProposalState;
  timestamp: bigint;
  approved: Address[];
  rejected: Address[];
  cancelled: Address[];
  executedAt?: number;
  executeSig?: Sig;
}

interface Pending {
  status: SignatureStatus;
  confirmAt: number;
}

export interface LocalChainOptions {
  snapshot: SquadronSnapshot;
  proposals: readonly ProposalView[];
  /** Optional stored account bytes for the real configuration decoder. */
  storedConfigs?: ReadonlyMap<string, Uint8Array>;
  /** Chain time at start, in ms. */
  startAt: number;
  now?: () => number;
  scenario?: () => LocalScenario;
}

export class LocalChain implements Rpc {
  readonly endpoint = LOCAL_ENDPOINTS[0];
  readonly snapshot: SquadronSnapshot;
  readonly #base: Map<string, ProposalView>;
  readonly #state = new Map<string, ProposalState_>();
  readonly #messages = new Map<string, Uint8Array>();
  readonly #decoded = new Map<string, { actions: ProposalView["actions"]; flags: ProposalView["flags"] }>();
  readonly #sigs = new Map<Sig, Pending>();
  readonly #now: () => number;
  readonly #t0: number;
  readonly #startAt: number;
  readonly #scenario: () => LocalScenario;

  /** The current steering, for the data source that follows this chain. */
  scenario(): LocalScenario {
    return this.#scenario();
  }
  #height = 312_000_000;
  #listeners = new Set<() => void>();

  constructor(o: LocalChainOptions) {
    this.snapshot = o.snapshot;
    this.#now = o.now ?? Date.now;
    this.#t0 = this.#now();
    this.#startAt = o.startAt;
    this.#scenario = o.scenario ?? (() => ({}));
    this.#base = new Map(o.proposals.filter(p => p.kind === "vault" ||
      (p.kind === "config" && o.storedConfigs?.has(p.index))).map(p => [p.index, p]));
    for (const p of this.#base.values()) {
      this.#state.set(p.index, {
        index: BigInt(p.index),
        status: p.status,
        timestamp: BigInt(Math.floor(p.statusAt / 1000)),
        approved: [...p.approved],
        rejected: [...p.rejected],
        cancelled: [...p.cancelled],
      });
      if (p.kind === "config") {
        this.#messages.set(p.index, o.storedConfigs!.get(p.index)!.slice());
        continue;
      }
      const payload = this.#vaultTransaction(p);
      const tx = payload.tx;
      this.#messages.set(p.index, tx);
      this.#decoded.set(payload.hash, { actions: p.actions, flags: p.flags });
    }
  }

  /** Chain time in ms: the start time plus the local time elapsed since the chain was made. */
  chainNow(): number {
    return this.#startAt + (this.#now() - this.#t0);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #vaultTransaction(p: ProposalView): { tx: Uint8Array; hash: string } {
    const vault = vaultPda(p.multisig, p.vaultIndex ?? 0);
    const data = new TextEncoder().encode(`opensquadron proposal ${p.index}`);
    const message = {
      numSigners: 1,
      numWritableSigners: 1,
      numWritableNonSigners: 0,
      accountKeys: [vault, MEMO_PROGRAM],
      instructions: [{ programIdIndex: 1, accountIndexes: [] as number[], data }],
      addressTableLookups: [] as { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[],
    };
    const tx = writeVaultTransaction({
      multisig: p.multisig, creator: p.creator, index: BigInt(p.index), bump: 255,
      vaultIndex: p.vaultIndex ?? 0, vaultBump: 255, ephemeralSignerBumps: [], message,
    });
    // The payload a vault intent hashes: the stored message in the compact encoding.
    return { tx, hash: sha256Hex(encodeVaultMessage(message)) };
  }

  /** Decodes the payload a read returns: the projection recorded for exactly these bytes. */
  readonly decode: PayloadDecoder = (tx: TransactionAccount) => this.recorded(tx);

  /** The same projection, synchronously: for callers that decode without reads (Activity's reclaim). */
  recorded(tx: TransactionAccount): { actions: DecodedAction[]; flags: RiskFlag[] } {
    const found = this.#decoded.get(sha256Hex(tx.payload));
    if (found && this.#scenario().changed) {
      return { actions: structuredClone(found.actions), flags: [...structuredClone(found.flags), { code: "AUTHORITY_CHANGE", severity: "danger", enforcement: "advisory", evidence: { account: tx.multisig } }] };
    }
    if (found) return { actions: structuredClone(found.actions), flags: structuredClone(found.flags) };
    return { actions: [], flags: [{ code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { reason: "The payload is not one this chain recorded" } }] };
  }

  #account(address: Address): AccountInfo | null {
    const slot = this.#slot();
    const info = (owner: Address, data: Uint8Array): AccountInfo => ({ address, owner, lamports: "1461600", executable: false, dataB64: b64(data), slot });
    if (address === CLOCK_SYSVAR) return info(SYSVAR_OWNER, writeClock(BigInt(slot), BigInt(Math.floor(this.chainNow() / 1000))));
    const s = this.snapshot;
    if (address === s.multisig) {
      return info(SQUADS_PROGRAM_ID, writeMultisig({
        createKey: s.createKey, configAuthority: s.configAuthority, threshold: s.threshold, timeLockSec: s.timeLockSec,
        transactionIndex: BigInt(s.transactionIndex), staleTransactionIndex: BigInt(s.staleTransactionIndex), rentCollector: s.rentCollector,
        bump: 255, members: s.members.map((m) => ({ key: m.key, mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0) })),
      }));
    }
    for (const [index, st] of this.#state) {
      if (address === proposalPda(s.multisig, st.index)) {
        return info(SQUADS_PROGRAM_ID, writeProposal({ multisig: s.multisig, transactionIndex: st.index, status: st.status, timestamp: st.timestamp, bump: 255, approved: st.approved, rejected: st.rejected, cancelled: st.cancelled }));
      }
      if (address === transactionPda(s.multisig, st.index)) return info(SQUADS_PROGRAM_ID, this.#messages.get(index)!);
    }
    return null;
  }

  #slot(): number {
    return 381_245_117 + Math.floor((this.chainNow() - this.#startAt) / 400);
  }

  async getAccount(address: Address, _o?: ReadOptions): Promise<AccountInfo | null> {
    return this.#account(address);
  }

  async getAccounts(addresses: Address[], _o?: ReadOptions): Promise<(AccountInfo | null)[]> {
    return addresses.map((a) => this.#account(a));
  }

  async readVerified(addresses: Address[], _o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (this.#scenario().down) throw new Error("Neither endpoint answered.");
    const accounts = addresses.map((a) => this.#account(a));
    const match = !this.#scenario().mismatch;
    const read: VerifiedRead = {
      match,
      endpoints: [...LOCAL_ENDPOINTS],
      accounts: accounts.map((info, i) => {
        const data = info ? unb64(info.dataB64) : new Uint8Array();
        const tagged = new Uint8Array(data.length + 1);
        tagged[0] = info ? 1 : 0;
        tagged.set(data, 1);
        return { address: addresses[i]!, dataHash: sha256Hex(tagged), slot: info?.slot ?? this.#slot() };
      }),
    };
    return { accounts: match ? accounts : [], read };
  }

  /** The Clock from both endpoints, as `SolanaRpc.readClock` reports it: one chain, so one clock. */
  async readClock(_o?: ReadOptions): Promise<ClockRead> {
    await new Promise((resolve) => setTimeout(resolve, 40));
    if (this.#scenario().down) throw new Error("Neither endpoint answered.");
    const slot = this.#slot();
    const clock = { slot, epoch: 0, unixTimestamp: Math.floor(this.chainNow() / 1000) };
    const match = !this.#scenario().mismatch;
    return { clock: match ? clock : null, read: { match, endpoints: [...LOCAL_ENDPOINTS], slots: [slot, slot] } };
  }

  async getProgramAccounts(_programId: Address, _filters: ProgramAccountFilter[], _o?: ReadOptions): Promise<AccountInfo[]> {
    return [];
  }

  /** One reader per endpoint, for spending-limit discovery; the local chain holds no spending limits. */
  readers(): readonly [Rpc, Rpc] {
    return LOCAL_ENDPOINTS.map((endpoint) => ({ ...this.#bound(), endpoint })) as unknown as readonly [Rpc, Rpc];
  }

  #bound(): Rpc {
    return {
      endpoint: this.endpoint,
      getAccount: (a, o) => this.getAccount(a, o),
      getAccounts: (a, o) => this.getAccounts(a, o),
      readVerified: (a, o) => this.readVerified(a, o),
      getProgramAccounts: (p, f, o) => this.getProgramAccounts(p, f, o),
      getLatestBlockhash: (o) => this.getLatestBlockhash(o),
      simulate: (t, o) => this.simulate(t, o),
      send: (t) => this.send(t),
      getSignatureStatuses: (s) => this.getSignatureStatuses(s),
    };
  }

  async getLatestBlockhash(_o?: ReadOptions): Promise<Blockhash> {
    this.#height += 1;
    const hash = hexBytes(sha256Hex(new TextEncoder().encode(`block ${this.#height}`)));
    return { blockhash: base58(hash), lastValidBlockHeight: this.#height + 150, slot: this.#slot() };
  }

  #squads(txB64: string): { payer: Address; signature: Uint8Array; calls: { name: string; keys: Address[] }[] } {
    const tx = VersionedTransaction.deserialize(unb64(txB64));
    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const calls = tx.message.compiledInstructions
      .filter((ix) => keys[ix.programIdIndex] === SQUADS_PROGRAM_ID)
      .map((ix) => ({ name: squadsInstructionName(ix.data) ?? "unknown", keys: ix.accountKeyIndexes.map((i) => keys[i] ?? "") }));
    return { payer: keys[0] ?? "", signature: tx.signatures[0] ?? new Uint8Array(64), calls };
  }

  async simulate(txB64: string, _o: SimulateOptions): Promise<SimulationResult> {
    const { calls } = this.#squads(txB64);
    if (this.#scenario().executeFails && calls.some((c) => c.name === "vault_transaction_execute")) {
      return { err: '{"InstructionError":[2,{"Custom":6011}]}', logs: ["Program log: The keeper refused the price"], slot: this.#slot() };
    }
    return { err: null, logs: [], unitsConsumed: 48_200, slot: this.#slot() };
  }

  #target(keys: Address[], kind: "proposal" | "transaction"): ProposalState_ | undefined {
    for (const st of this.#state.values()) {
      const a = kind === "proposal" ? proposalPda(this.snapshot.multisig, st.index) : transactionPda(this.snapshot.multisig, st.index);
      if (keys.includes(a)) return st;
    }
    return undefined;
  }

  async send(txB64: string): Promise<Sig> {
    const { payer, signature, calls } = this.#squads(txB64);
    if (!signature.some((b) => b !== 0)) throw new Error("Transaction signature verification failure");
    const sig = base58(signature);
    const at = BigInt(Math.floor(this.chainNow() / 1000));
    const voters = this.snapshot.members.filter((m) => m.vote).length;
    for (const call of calls) {
      if (call.name === "vault_transaction_execute" || call.name === "config_transaction_execute") {
        const st = this.#target(call.keys, "transaction");
        if (st) Object.assign(st, { status: "executed", timestamp: at, executedAt: this.chainNow(), executeSig: sig });
        continue;
      }
      const st = this.#target(call.keys, "proposal");
      if (!st) continue;
      if (call.name === "proposal_approve" && !st.approved.includes(payer)) {
        st.approved.push(payer);
        if (st.approved.length >= this.snapshot.threshold) Object.assign(st, { status: "approved", timestamp: at });
      } else if (call.name === "proposal_reject" && !st.rejected.includes(payer)) {
        st.rejected.push(payer);
        if (st.rejected.length >= voters - this.snapshot.threshold + 1) Object.assign(st, { status: "rejected", timestamp: at });
      } else if (call.name === "proposal_cancel_v2" && !st.cancelled.includes(payer)) {
        st.cancelled = st.cancelled.filter(k => this.snapshot.members.some(m => m.key === k));
        st.cancelled.push(payer);
        if (st.cancelled.length >= this.snapshot.threshold) Object.assign(st, { status: "cancelled", timestamp: at });
      }
    }
    if (!this.#sigs.has(sig)) {
      this.#sigs.set(sig, { status: { signature: sig, slot: this.#slot(), confirmationStatus: "confirmed", err: null }, confirmAt: this.#now() + 900 });
    }
    for (const l of this.#listeners) l();
    return sig;
  }

  async getSignatureStatuses(signatures: Sig[]): Promise<(SignatureStatus | null)[]> {
    return signatures.map((s) => {
      const p = this.#sigs.get(s);
      if (!p) return null;
      if (this.#now() < p.confirmAt) return { ...p.status, confirmationStatus: "processed" };
      return p.status;
    });
  }

  /** The proposal as the chain holds it now, over the recorded projection. */
  proposal(index: string): ProposalView | undefined {
    const base = this.#base.get(index);
    const st = this.#state.get(index);
    if (!base || !st) return base;
    const statusAt = Number(st.timestamp) * 1000;
    const view: ProposalView = { ...base, status: st.status, statusAt, approved: [...st.approved], rejected: [...st.rejected], cancelled: [...st.cancelled] };
    if (st.status === "approved") view.executableAt = statusAt + this.snapshot.timeLockSec * 1000;
    else delete view.executableAt;
    return view;
  }

  /** The keeper's progress after an execute this chain received, or null when none happened. */
  settlement(index: string): Settlement | null {
    const st = this.#state.get(index);
    const base = this.#base.get(index);
    if (!st?.executedAt || !st.executeSig || !base?.actions.some((a) => "settle" in a && a.settle === "keeper")) return null;
    const elapsed = this.chainNow() - st.executedAt;
    const request = ephemeralSignerPda(transactionPda(this.snapshot.multisig, st.index), 0);
    const pending: Settlement = { state: "pending", request, expiresAt: st.executedAt + 45_000 };
    switch (this.#scenario().settlement ?? "filled") {
      case "filled":
        return elapsed < 6_000 ? pending : { state: "filled", fillSig: sig64(`fill ${index}`) };
      case "refunded":
        if (elapsed < 6_000) return pending;
        if (elapsed < 12_000) return { state: "refundPending", request };
        return { state: "refunded", reason: "The price left the limit before a keeper filled it.", refundSig: sig64(`refund ${index}`) };
      case "failed":
        return elapsed < 6_000 ? pending : { state: "failed", code: "KeeperRejected", retryable: true };
    }
  }
}
