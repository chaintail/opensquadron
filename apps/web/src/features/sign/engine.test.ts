/**
 * The signing engine over a two-endpoint pair held in memory: real Squads account bytes (the SDK's
 * own serialisers and the fixture writers), the lookup-table layout, the Clock, and SPL token
 * accounts. Regressions for QA-03a BLOCKER-3, BLOCKER-4c, HIGH-2, HIGH-4a and MEDIUM-4.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, TransactionMessage } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { AccountInfo, Address, ProgramAccountFilter, ReadOptions, Rpc, SimulationResult, VerifiedRead } from "@opensquadron/contracts";
import { RpcError, SolanaRpc, TransactionExpiredError } from "@opensquadron/solana";
import type { ClockRead } from "@opensquadron/solana";
import { multisigPda, proposalPda, spendingLimitPda, squadronSnapshot, transactionPda, vaultPda } from "@opensquadron/squads";
import { decodeTransactionAccount, encodeVaultMessage } from "@opensquadron/txcheck";
import { decodeBase58 } from "../../app/address.ts";
import { createSignEngine, DEFAULT_CONFIRM_TIMEOUT_MS, DEFAULT_RESEND_INTERVAL_MS, LIVE_EXPIRY_POLL_INTERVAL_MS } from "./engine.ts";
import type { SigningRead, SigningRpc } from "./engine.ts";
import { writeClock, writeMultisig, writeProposal, writeVaultTransaction } from "./fixture/accounts.ts";
import { decode as decodeJupiter } from "@opensquadron/venue-jupiter";
import { decode as decodePercolator } from "@opensquadron/venue-percolator";
import { createLiveEngine, livePayloadDecoder, livePrelude, venuesOf } from "./live.ts";
import type { SigningVenue } from "./live.ts";
import { blockFor, needsAck, sameShown } from "./model.ts";
import { rememberAgent } from "../../data/live/agentAuthority.ts";
import { walletHandoff } from "../../app/transactionGuard.ts";
import { accessProblem, AGENT_ACCESS_BLOCK, grantKeys, permissionsFor, REVIEW_ACCESS, UNREADABLE_ACCESS } from "./authority.ts";
import type { GrantReview } from "./authority.ts";
import { createSignFlowController, PendingStore } from "./flow.ts";
import type { SheetAction } from "./engine.ts";

const A = "https://rpc.first-provider.example";
const B = "https://rpc.second-provider.example";
const SQUADS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const ALT_PROGRAM = "AddressLookupTab1e1111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const SYSVAR = "Sysvar1111111111111111111111111111111111111";
const SLOT = 400_000_000;
const NOW_S = 1_796_385_600n;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const key = () => Keypair.generate().publicKey.toBase58();

interface Raw { owner: Address; data: Uint8Array }

/** Two endpoints over one store; `second` may change what the second endpoint answers. */
class Pair implements SigningRpc {
  readonly endpoint = A;
  readonly store = new Map<Address, Raw>();
  second?: (address: Address, raw: Raw | null) => Raw | null;
  secondClockAhead = 0;

  #info(address: Address, raw: Raw | null): AccountInfo | null {
    return raw ? { address, owner: raw.owner, lamports: "1000000", executable: false, dataB64: b64(raw.data), slot: SLOT } : null;
  }
  #at(endpoint: string, address: Address): AccountInfo | null {
    const raw = this.store.get(address) ?? null;
    return this.#info(address, endpoint === B && this.second ? this.second(address, raw) : raw);
  }
  async getAccount(address: Address) { return this.#at(A, address); }
  async getAccounts(addresses: Address[]) { return addresses.map((a) => this.#at(A, a)); }
  async readVerified(addresses: Address[], _o?: ReadOptions): Promise<{ accounts: (AccountInfo | null)[]; read: VerifiedRead }> {
    if (addresses.length === 0) throw new Error("Verification requires accounts");
    const first = addresses.map((a) => this.#at(A, a));
    const second = addresses.map((a) => this.#at(B, a));
    const match = first.every((x, i) => JSON.stringify(x) === JSON.stringify(second[i]));
    const accounts = first.map((info, i) => {
      const data = info ? Buffer.from(info.dataB64, "base64") : Buffer.alloc(0);
      const tagged = Buffer.concat([Buffer.from([info ? 1 : 0]), data]);
      return { address: addresses[i]!, dataHash: createHash("sha256").update(tagged).digest("hex"), slot: SLOT };
    });
    return { accounts: match ? first : [], read: { match, endpoints: [A, B], accounts } };
  }
  async readClock(): Promise<ClockRead> {
    const first = { slot: SLOT, epoch: 900, unixTimestamp: Number(NOW_S) };
    const second = { slot: SLOT + 1, epoch: 900, unixTimestamp: Number(NOW_S) + this.secondClockAhead };
    const ok = Math.abs(second.unixTimestamp - first.unixTimestamp) <= 150;
    return { clock: ok ? first : null, read: { match: ok, endpoints: [A, B], slots: [SLOT, SLOT + 1] } };
  }
  async getProgramAccounts(programId: Address, filters: ProgramAccountFilter[]): Promise<AccountInfo[]> {
    const out: AccountInfo[] = [];
    for (const [address, raw] of this.store) {
      if (raw.owner !== programId) continue;
      const fits = filters.every((f) => {
        if (!("memcmp" in f)) return raw.data.length === f.dataSize;
        const want = decodeBase58(f.memcmp.bytesB58)!;
        return want.every((b, i) => raw.data[f.memcmp.offset + i] === b);
      });
      if (fits) out.push(this.#info(address, raw)!);
    }
    return out;
  }
  async getLatestBlockhash() { return { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 1_000, slot: SLOT }; }
  async simulate(): Promise<SimulationResult> { return { err: null, logs: [], unitsConsumed: 60_000, slot: SLOT }; }
  async send(): Promise<string> { throw new Error("not sent in tests"); }
  async getSignatureStatuses() { return []; }
  /** One reader per endpoint, for spending-limit discovery. */
  readers(): readonly [Rpc, Rpc] {
    const reader = (endpoint: string): Rpc => ({
      endpoint,
      getAccount: (a) => this.getAccount(a), getAccounts: (a) => this.getAccounts(a), readVerified: (a, o) => this.readVerified(a, o),
      getProgramAccounts: (p, f) => this.getProgramAccounts(p, f), getLatestBlockhash: () => this.getLatestBlockhash(),
      simulate: () => this.simulate(), send: () => this.send(), getSignatureStatuses: () => this.getSignatureStatuses(),
    });
    return [reader(A), reader(B)];
  }
}

interface World { pair: Pair; multisig: Address; human: Keypair; other: Keypair }

function world(): World {
  const pair = new Pair();
  const createKey = key();
  const multisig = multisigPda(createKey);
  const human = Keypair.generate();
  const other = Keypair.generate();
  pair.store.set(multisig, { owner: SQUADS, data: writeMultisig({
    createKey, configAuthority: null, threshold: 1, timeLockSec: 0, transactionIndex: 3n, staleTransactionIndex: 0n, rentCollector: null, bump: 255,
    members: [{ key: human.publicKey.toBase58(), mask: 7 }, { key: other.publicKey.toBase58(), mask: 7 }],
  }) });
  pair.store.set(CLOCK, { owner: SYSVAR, data: writeClock(BigInt(SLOT), NOW_S) });
  return { pair, multisig, human, other };
}

function proposal(w: World, index: bigint, status: "active" | "approved" = "active") {
  w.pair.store.set(proposalPda(w.multisig, index.toString()), { owner: SQUADS, data: writeProposal({
    multisig: w.multisig, transactionIndex: index, status, timestamp: NOW_S - 60n, bump: 255,
    approved: status === "approved" ? [w.human.publicKey.toBase58()] : [], rejected: [], cancelled: [],
  }) });
}

function configTransaction(w: World, index: bigint, actions: squads.generated.ConfigAction[]) {
  const [data] = squads.accounts.ConfigTransaction.fromArgs({
    multisig: new PublicKey(w.multisig), creator: w.human.publicKey, index: index as never, bump: 255, actions,
  }).serialize();
  w.pair.store.set(transactionPda(w.multisig, index.toString()), { owner: SQUADS, data: Uint8Array.from(data) });
  proposal(w, index, "approved");
}

function spendingLimit(w: World, members: PublicKey[]): Address {
  const createKey = Keypair.generate().publicKey;
  const address = spendingLimitPda(w.multisig, createKey.toBase58());
  const [data] = squads.accounts.SpendingLimit.fromArgs({
    multisig: new PublicKey(w.multisig), createKey, vaultIndex: 0, mint: PublicKey.default, amount: 1_000_000_000n as never,
    period: squads.types.Period.Day, remainingAmount: 1_000_000_000n as never, lastReset: 0n as never, bump: 255, members, destinations: [],
  }).serialize();
  w.pair.store.set(address, { owner: SQUADS, data: Uint8Array.from(data) });
  return address;
}

function lookupTable(addresses: Address[], owner = ALT_PROGRAM, deactivationSlot = 0xffff_ffff_ffff_ffffn): Raw {
  const data = Buffer.alloc(56 + addresses.length * 32);
  data.writeUInt32LE(1, 0);
  data.writeBigUInt64LE(deactivationSlot, 4);
  addresses.forEach((a, i) => new PublicKey(a).toBuffer().copy(data, 56 + i * 32));
  return { owner, data: Uint8Array.from(data) };
}

/** A vault transaction whose one instruction is a System transfer; its recipient sits in `table`. */
function vaultTransferThroughTable(w: World, index: bigint, table: Address) {
  const vault = vaultPda(w.multisig, 0);
  const message = {
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0,
    accountKeys: [vault, "11111111111111111111111111111111"],
    instructions: [{ programIdIndex: 1, accountIndexes: [0, 2], data: Uint8Array.from([2, 0, 0, 0, 232, 3, 0, 0, 0, 0, 0, 0]) }],
    addressTableLookups: [{ accountKey: table, writableIndexes: [0], readonlyIndexes: [] as number[] }],
  };
  w.pair.store.set(transactionPda(w.multisig, index.toString()), { owner: SQUADS, data: writeVaultTransaction({
    multisig: w.multisig, creator: w.human.publicKey.toBase58(), index, bump: 255, vaultIndex: 0, vaultBump: 255, ephemeralSignerBumps: [], message,
  }) });
  proposal(w, index);
}

function engineFor(w: World, withReaders = true) {
  return createSignEngine({ rpc: w.pair, decode: livePayloadDecoder, ...(withReaders ? { readers: w.pair.readers() } : {}) });
}

async function readOk(w: World, index: string, withReaders = true): Promise<SigningRead> {
  const r = await engineFor(w, withReaders).read(w.multisig, index);
  assert.equal(r.kind, "read");
  return r as SigningRead;
}

test("a lookup table that is not owned by the lookup-table program is refused (HIGH-2)", async () => {
  const w = world();
  const table = key();
  const recipient = key();
  w.pair.store.set(table, lookupTable([recipient], key()));
  vaultTransferThroughTable(w, 1n, table);
  await assert.rejects(engineFor(w).read(w.multisig, "1"), /owner/i);
});

test("a deactivated lookup table is refused, a live one resolves (HIGH-2)", async () => {
  const w = world();
  const dead = key();
  const live = key();
  const recipient = key();
  w.pair.store.set(dead, lookupTable([recipient], ALT_PROGRAM, 5n));
  w.pair.store.set(live, lookupTable([recipient]));
  vaultTransferThroughTable(w, 1n, dead);
  vaultTransferThroughTable(w, 2n, live);
  await assert.rejects(engineFor(w).read(w.multisig, "1"), /deactivated/i);
  const r = await readOk(w, "2");
  assert.equal(r.actions[0]?.kind, "transfer");
  assert.equal(r.actions[0]?.kind === "transfer" && r.actions[0].to, recipient);
});

test("chain time comes from both endpoints' Clocks; a Clock gap past the rule is a mismatch (BLOCKER-3)", async () => {
  const w = world();
  configTransaction(w, 1n, [{ __kind: "SetTimeLock", newTimeLock: 60 }]);
  w.pair.secondClockAhead = 2;
  const r = await readOk(w, "1");
  assert.equal(r.chainNow, Number(NOW_S) * 1000);
  w.pair.secondClockAhead = 400;
  assert.equal((await engineFor(w).read(w.multisig, "1")).kind, "mismatch");
});

test("a config proposal is worded with the spending limits both endpoints hold (BLOCKER-4c)", async () => {
  const w = world();
  const limit = spendingLimit(w, [w.other.publicKey]);
  configTransaction(w, 1n, [{ __kind: "RemoveMember", oldMember: w.other.publicKey }]);
  configTransaction(w, 2n, [{ __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(limit) }]);
  const remove = await readOk(w, "1");
  const a = remove.actions[0]!;
  assert.equal(a.kind, "config");
  assert.match(a.kind === "config" ? a.after : "", /spending limit/i);
  const drop = await readOk(w, "2");
  const b = drop.actions[0]!;
  assert.equal(b.kind, "config");
  assert.doesNotMatch(b.kind === "config" ? b.after : "", /is not a spending limit/i);
  // Without readers for both endpoints a config proposal is not shown at all.
  await assert.rejects(engineFor(w, false).read(w.multisig, "1"), /spending limits/);
});

test("spending-limit discovery that differs between the endpoints is a mismatch (BLOCKER-4c)", async () => {
  const w = world();
  const limit = spendingLimit(w, [w.other.publicKey]);
  configTransaction(w, 1n, [{ __kind: "RemoveMember", oldMember: w.other.publicKey }]);
  const [first, second] = w.pair.readers();
  const engine = createSignEngine({
    rpc: w.pair, decode: livePayloadDecoder,
    readers: [first, { ...second, getProgramAccounts: async (p, f) => (await second.getProgramAccounts(p, f)).filter((x) => x.address !== limit) }],
  });
  assert.equal((await engine.read(w.multisig, "1")).kind, "mismatch");
});

test("an approved RemoveMember builds its execute with both endpoints' readers (MEDIUM-4)", async () => {
  const w = world();
  configTransaction(w, 1n, [{ __kind: "RemoveMember", oldMember: w.other.publicKey }]);
  const engine = engineFor(w);
  const r = await engine.read(w.multisig, "1");
  assert.equal(r.kind, "read");
  const prepared = await engine.prepare("execute", r as SigningRead, w.human.publicKey.toBase58());
  assert.equal(prepared.purpose, "proposal.execute");
});

test("an unchecked SPL transfer decodes with the mint read from both endpoints (HIGH-4a)", async () => {
  const w = world();
  const vault = vaultPda(w.multisig, 0);
  const mint = key();
  const source = key();
  const dest = key();
  const mintData = Buffer.alloc(82);
  mintData[44] = 6;
  mintData[45] = 1;
  w.pair.store.set(mint, { owner: TOKEN, data: Uint8Array.from(mintData) });
  for (const [account, owner] of [[source, vault], [dest, key()]] as const) {
    const data = Buffer.alloc(165);
    new PublicKey(mint).toBuffer().copy(data, 0);
    new PublicKey(owner).toBuffer().copy(data, 32);
    data[108] = 1;
    w.pair.store.set(account, { owner: TOKEN, data: Uint8Array.from(data) });
  }
  const amount = Buffer.alloc(9);
  amount[0] = 3;
  amount.writeBigUInt64LE(50_000_000n, 1);
  const compiled = new TransactionMessage({
    payerKey: new PublicKey(vault), recentBlockhash: PublicKey.default.toBase58(),
    instructions: [{ programId: new PublicKey(TOKEN), data: amount, keys: [
      { pubkey: new PublicKey(source), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(dest), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(vault), isSigner: true, isWritable: false },
    ] }],
  }).compileToV0Message();
  const message = {
    numSigners: compiled.header.numRequiredSignatures,
    numWritableSigners: compiled.header.numRequiredSignatures - compiled.header.numReadonlySignedAccounts,
    numWritableNonSigners: compiled.staticAccountKeys.length - compiled.header.numRequiredSignatures - compiled.header.numReadonlyUnsignedAccounts,
    accountKeys: compiled.staticAccountKeys.map((k) => k.toBase58()),
    instructions: compiled.compiledInstructions.map((c) => ({ programIdIndex: c.programIdIndex, accountIndexes: [...c.accountKeyIndexes], data: Uint8Array.from(c.data) })),
    addressTableLookups: [] as { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[],
  };
  assert.ok(encodeVaultMessage(message).length > 0);
  w.pair.store.set(transactionPda(w.multisig, "1"), { owner: SQUADS, data: writeVaultTransaction({
    multisig: w.multisig, creator: w.human.publicKey.toBase58(), index: 1n, bump: 255, vaultIndex: 0, vaultBump: 255, ephemeralSignerBumps: [], message,
  }) });
  proposal(w, 1n);
  const r = await readOk(w, "1");
  const t = r.actions[0]!;
  assert.equal(t.kind, "transfer");
  assert.deepEqual(t.kind === "transfer" ? [t.amount, t.asset.mint, t.asset.decimals] : [], ["50", mint, 6]);
  assert.deepEqual(r.flags, []);
  // A mint that the second endpoint reads differently stops the read as a mismatch.
  w.pair.second = (address, raw) => (address === mint && raw ? { ...raw, data: Uint8Array.from([...raw.data.slice(0, 44), 9, ...raw.data.slice(45)]) } : raw);
  assert.equal((await engineFor(w).read(w.multisig, "1")).kind, "mismatch");
});

/** The pinned Percolator core program. */
const PERCOLATOR = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB";

/** A vault transaction holding `instructions`, compiled as the vault, and its active proposal. */
function vaultTransaction(w: World, index: bigint, instructions: { programId: Address; keys: { pubkey: Address; isSigner: boolean; isWritable: boolean }[]; data: Uint8Array }[]) {
  const vault = vaultPda(w.multisig, 0);
  const compiled = new TransactionMessage({
    payerKey: new PublicKey(vault), recentBlockhash: PublicKey.default.toBase58(),
    instructions: instructions.map((ix) => ({ programId: new PublicKey(ix.programId), data: Buffer.from(ix.data), keys: ix.keys.map((k) => ({ ...k, pubkey: new PublicKey(k.pubkey) })) })),
  }).compileToV0Message();
  const message = {
    numSigners: compiled.header.numRequiredSignatures,
    numWritableSigners: compiled.header.numRequiredSignatures - compiled.header.numReadonlySignedAccounts,
    numWritableNonSigners: compiled.staticAccountKeys.length - compiled.header.numRequiredSignatures - compiled.header.numReadonlyUnsignedAccounts,
    accountKeys: compiled.staticAccountKeys.map((k) => k.toBase58()),
    instructions: compiled.compiledInstructions.map((c) => ({ programIdIndex: c.programIdIndex, accountIndexes: [...c.accountKeyIndexes], data: Uint8Array.from(c.data) })),
    addressTableLookups: [] as { accountKey: Address; writableIndexes: number[]; readonlyIndexes: number[] }[],
  };
  w.pair.store.set(transactionPda(w.multisig, index.toString()), { owner: SQUADS, data: writeVaultTransaction({
    multisig: w.multisig, creator: w.human.publicKey.toBase58(), index, bump: 255, vaultIndex: 0, vaultBump: 255, ephemeralSignerBumps: [], message,
  }) });
  proposal(w, index);
}

/** A Percolator matcher trade for the vault's portfolio: the venue claims it and words it `unknown`. */
function matcherTrade(w: World) {
  const data = new Uint8Array(20);
  data.set([23, 1, 4, 0]);
  const vault = vaultPda(w.multisig, 0);
  return { programId: PERCOLATOR, data, keys: [
    { pubkey: key(), isSigner: false, isWritable: true }, { pubkey: key(), isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: true, isWritable: false }, { pubkey: key(), isSigner: false, isWritable: false },
  ] };
}

test("a venue instruction the venue words as unknown is flagged UNKNOWN_PROGRAM and hard-blocks approve and execute (AND-01, fix review R2)", async () => {
  const w = world();
  const trade = matcherTrade(w);
  vaultTransaction(w, 1n, [trade]);
  const r = await readOk(w, "1");
  assert.equal(r.actions.length, 1);
  const a = r.actions[0]!;
  assert.equal(a.kind, "unknown");
  assert.deepEqual(a.kind === "unknown" ? [a.programId, a.accounts.map((k) => k.pubkey)] : [], [PERCOLATOR, trade.keys.map((k) => k.pubkey)]);
  assert.deepEqual(r.flags.map((f) => [f.code, f.evidence.programId]), [["UNKNOWN_PROGRAM", PERCOLATOR]]);
  const now = Number(NOW_S) * 1000;
  const voter = w.human.publicKey.toBase58();
  assert.equal(blockFor("approve", r, voter, now)?.kind, "unknown");
  assert.equal(blockFor("approveAndExecute", r, voter, now)?.kind, "unknown");
  assert.equal(blockFor("execute", { ...r, status: "approved" }, voter, now)?.kind, "unknown");
  assert.equal(blockFor("reject", r, voter, now), null);
  assert.equal(blockFor("cancel", { ...r, status: "approved" }, voter, now), null);
  assert.equal(needsAck("approve", r), false);
});

test("config spending-limit enumeration failure shows effect unknown and hard-blocks approve/execute while keeping reject/cancel open (AND-03)", async () => {
  const w = world();
  const limit = spendingLimit(w, [w.other.publicKey]);
  configTransaction(w, 1n, [{ __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(limit) }]);
  proposal(w, 1n, "active");
  configTransaction(w, 2n, [{ __kind: "RemoveMember", oldMember: w.other.publicKey }]);
  proposal(w, 2n, "active");
  configTransaction(w, 3n, [{
    __kind: "AddSpendingLimit", createKey: Keypair.generate().publicKey, vaultIndex: 0, mint: PublicKey.default,
    amount: 500_000_000n as never, period: squads.types.Period.Day, members: [w.other.publicKey], destinations: [],
  }]);
  proposal(w, 3n, "active");

  const [first, second] = w.pair.readers();
  const engine = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [first, { ...second, getProgramAccounts: async () => { throw new Error("RPC -32601: getProgramAccounts disabled"); } }],
  });
  const now = Number(NOW_S) * 1000;
  const voter = w.human.publicKey.toBase58();

  const dropRes = await engine.read(w.multisig, "1");
  assert.equal(dropRes.kind, "read");
  const drop = dropRes as SigningRead;
  const dropAction = drop.actions[0]!;
  assert.equal(dropAction.kind, "config");
  if (dropAction.kind === "config") {
    assert.doesNotMatch(dropAction.before, /\b0 spending limits\b/i);
    assert.doesNotMatch(dropAction.after, /No change|not a spending limit/i);
    assert.match(dropAction.after, /effect unknown/i);
  }
  assert.ok(drop.flags.some((f) => f.code === "UNKNOWN_PROGRAM"));
  assert.equal(blockFor("approve", drop, voter, now)?.kind, "unknown");
  assert.equal(blockFor("approveAndExecute", drop, voter, now)?.kind, "unknown");
  assert.equal(blockFor("execute", { ...drop, status: "approved" }, voter, now)?.kind, "unknown");
  assert.equal(blockFor("reject", drop, voter, now), null);
  assert.equal(blockFor("cancel", { ...drop, status: "approved" }, voter, now), null);

  const removeRes = await engine.read(w.multisig, "2");
  assert.equal(removeRes.kind, "read");
  const remove = removeRes as SigningRead;
  const removeAction = remove.actions[0]!;
  assert.equal(removeAction.kind, "config");
  if (removeAction.kind === "config") {
    assert.match(removeAction.after, /effect unknown/i);
  }
  assert.ok(remove.flags.some((f) => f.code === "UNKNOWN_PROGRAM"));
  assert.equal(blockFor("approve", remove, voter, now)?.kind, "unknown");
  assert.equal(blockFor("reject", remove, voter, now), null);

  const addRes = await engine.read(w.multisig, "3");
  assert.equal(addRes.kind, "read");
  const add = addRes as SigningRead;
  const addAction = add.actions[0]!;
  assert.equal(addAction.kind, "config");
  if (addAction.kind === "config") {
    assert.doesNotMatch(addAction.before, /\b0 spending limits\b/i);
    assert.match(addAction.after, /effect unknown/i);
  }
  assert.ok(add.flags.some((f) => f.code === "UNKNOWN_PROGRAM"));
  assert.equal(blockFor("approve", add, voter, now)?.kind, "unknown");

  // Direct call to livePayloadDecoder without spendingLimitsVerified: true also fails closed to effect unknown.
  const txInfo = (await w.pair.getAccount(transactionPda(w.multisig, "1")))!;
  const mInfo = (await w.pair.getAccount(w.multisig))!;
  const decodedDirect = await livePayloadDecoder(decodeTransactionAccount(Buffer.from(txInfo.dataB64, "base64")), [], {
    transaction: txInfo,
    snapshot: squadronSnapshot(mInfo, []),
    rpc: w.pair,
    minContextSlot: SLOT,
  });
  const directAction = decodedDirect.actions[0]!;
  assert.equal(directAction.kind, "config");
  if (directAction.kind === "config") {
    assert.doesNotMatch(directAction.after, /No change|not a spending limit/i);
    assert.match(directAction.after, /effect unknown/i);
  }
  assert.ok(decodedDirect.flags.some((f) => f.code === "UNKNOWN_PROGRAM"));
});

test("decideSignature requires both endpoints to agree on confirmed, failed, or expired (AND-06)", async () => {
  const w = world();
  const sig = "2".repeat(88);
  const confirmed = { signature: sig, slot: SLOT, confirmationStatus: "confirmed" as const, err: null };
  const failed = { signature: sig, slot: SLOT, confirmationStatus: "confirmed" as const, err: '{"InstructionError":[0,"Custom"]}' };
  const [r0, r1] = w.pair.readers();

  // Only endpoint A confirms while endpoint B still returns null -> undecided (never confirmed).
  const oneSided = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [
      { ...r0, getSignatureStatuses: async () => [confirmed] },
      { ...r1, getSignatureStatuses: async () => [null] },
    ],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await oneSided.decideSignature!(sig, 500)).state, "undecided");

  // Endpoint A confirms while endpoint B reports failed -> disagreement stays undecided.
  const disagree = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [
      { ...r0, getSignatureStatuses: async () => [confirmed] },
      { ...r1, getSignatureStatuses: async () => [failed] },
    ],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  const disagreeRes = await disagree.decideSignature!(sig, 500);
  assert.equal(disagreeRes.state, "undecided");
  if (disagreeRes.state === "undecided") assert.match(disagreeRes.message, /disagree/i);

  // Both endpoints confirm -> confirmed.
  const bothOk = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [
      { ...r0, getSignatureStatuses: async () => [confirmed] },
      { ...r1, getSignatureStatuses: async () => [confirmed] },
    ],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await bothOk.decideSignature!(sig, 500)).state, "confirmed");

  // Both endpoints fail -> failed.
  const bothFail = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [
      { ...r0, getSignatureStatuses: async () => [failed] },
      { ...r1, getSignatureStatuses: async () => [failed] },
    ],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await bothFail.decideSignature!(sig, 500)).state, "failed");

  // Both endpoints report expiry -> expired; only one expired -> undecided.
  const expiredReader = (base: Rpc) => ({
    ...base,
    confirm: async () => {
      throw new TransactionExpiredError({ signature: sig, lastValidBlockHeight: 500, blockHeight: 501, endpoint: base.endpoint });
    },
  });
  const bothExpired = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [expiredReader(r0), expiredReader(r1)],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await bothExpired.decideSignature!(sig, 500)).state, "expired");

  const oneExpired = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [expiredReader(r0), { ...r1, getSignatureStatuses: async () => [null] }],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await oneExpired.decideSignature!(sig, 500)).state, "undecided");

  // Plausibility check: both endpoints returning blockHeight == slot (slot-as-height bug) stays undecided.
  const slotAsHeightReader = (base: Rpc) => ({
    ...base,
    confirm: async () => {
      throw new TransactionExpiredError({ signature: sig, lastValidBlockHeight: 500, blockHeight: SLOT, endpoint: base.endpoint });
    },
  });
  const slotAsHeight = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [slotAsHeightReader(r0), slotAsHeightReader(r1)],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await slotAsHeight.decideSignature!(sig, 500)).state, "undecided");

  // Plausibility check: two endpoints disagreeing on block height by more than 150 blocks stays undecided.
  const heightReader = (base: Rpc, blockHeight: number) => ({
    ...base,
    confirm: async () => {
      throw new TransactionExpiredError({ signature: sig, lastValidBlockHeight: 500, blockHeight, endpoint: base.endpoint });
    },
  });
  const heightDisagree = createSignEngine({
    rpc: w.pair,
    decode: livePayloadDecoder,
    readers: [heightReader(r0, 501), heightReader(r1, 900)],
    confirmTimeoutMs: 20,
    pollIntervalMs: 5,
  });
  assert.equal((await heightDisagree.decideSignature!(sig, 500)).state, "undecided");
});

test("an execute asks the venue that owns a raw venue action for its prelude (fix review R1)", async () => {
  const w = world();
  vaultTransaction(w, 1n, [matcherTrade(w)]);
  const r = await readOk(w, "1");
  const refresh = { programId: PERCOLATOR, keys: [], dataB64: Buffer.from([24]).toString("base64") };
  const asked: string[] = [];
  const venues: SigningVenue[] = [
    { id: "jupiter", decode: decodeJupiter, prelude: async () => { asked.push("jupiter"); return { instructions: [], lookupTables: [], computeUnitLimit: 300_000 }; } },
    { id: "percolator", decode: decodePercolator, prelude: async (_c, t) => {
      asked.push("percolator");
      assert.deepEqual([t.multisig, t.transactionIndex, t.actions], [w.multisig, "1", r.actions]);
      return { instructions: [refresh], lookupTables: [], computeUnitLimit: 400_000 };
    } },
  ];
  assert.deepEqual(venuesOf(r.actions, venues).map((v) => v.id), ["percolator"]);
  assert.deepEqual(await livePrelude(w.pair, venues)(r), { instructions: [refresh], lookupTables: [], computeUnitLimit: 400_000 });
  assert.deepEqual(asked, ["percolator"]);
  // A raw instruction of a program no venue claims asks no venue.
  assert.deepEqual(venuesOf([{ kind: "unknown", programId: key(), accounts: [], dataHex: "01" }], venues), []);
});

test("FIX-SEND: two-endpoint SolanaRpc pair resolves to expired once lastValidBlockHeight passes on both endpoints", async () => {
  const sig = "3".repeat(88);
  let heightA = 1_000;
  let heightB = 1_000;
  let slotA = 1_200;
  let slotB = 1_200;
  let statusCalls = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isA = url.startsWith(A);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const handleOne = (req: { id: number; method: string }) => {
      if (req.method === "getSignatureStatuses") {
        statusCalls += 1;
        if (statusCalls >= 4) {
          heightA = 1_055;
          heightB = 1_055;
          slotA = 1_260;
          slotB = 1_260;
        }
        return { jsonrpc: "2.0", id: req.id, result: { context: { slot: isA ? slotA : slotB }, value: [null] } };
      }
      if (req.method === "getEpochInfo") {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            absoluteSlot: isA ? slotA : slotB,
            blockHeight: isA ? heightA : heightB,
            epoch: 900,
            slotIndex: 100,
            slotsInEpoch: 432_000,
          },
        };
      }
      if (req.method === "sendTransaction") {
        return { jsonrpc: "2.0", id: req.id, result: sig };
      }
      throw new Error(`Unexpected RPC method: ${req.method}`);
    };
    const payload = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const rpc = new SolanaRpc([A, B], { fetch: mockFetch, retries: 0, batchSize: 1 });
  const readers = [
    new SolanaRpc([A], { fetch: mockFetch, retries: 0, batchSize: 1 }),
    new SolanaRpc([B], { fetch: mockFetch, retries: 0, batchSize: 1 }),
  ] as const;
  const engine = createSignEngine({
    rpc,
    decode: livePayloadDecoder,
    readers,
    confirmTimeoutMs: 250,
    pollIntervalMs: 10,
  });

  const decision = await engine.decideSignature!(sig, 1_050);
  assert.equal(decision.state, "expired");
});

test("FIX-SEND: createLiveEngine sends to primary and secondary, re-sends identical bytes until confirmed, ignores/counts resend errors, and stops on confirm", async () => {
  assert.equal(DEFAULT_RESEND_INTERVAL_MS, 2_000);
  assert.equal(DEFAULT_CONFIRM_TIMEOUT_MS, 120_000);
  assert.equal(LIVE_EXPIRY_POLL_INTERVAL_MS, 4_000);

  const sig = "4".repeat(88);
  const signedB64 = Buffer.from("signed-wire-bytes-v1").toString("base64");
  const sentPrimary: string[] = [];
  const sentSecondary: string[] = [];
  let primarySendAttempt = 0;
  let secondarySendAttempt = 0;
  let confirmed = false;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isA = url.startsWith(A);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const handleOne = (req: { id: number; method: string; params?: unknown[] }) => {
      if (req.method === "sendTransaction") {
        const tx = String(req.params?.[0] ?? "");
        if (isA) {
          primarySendAttempt += 1;
          sentPrimary.push(tx);
          if (primarySendAttempt === 2) {
            return { jsonrpc: "2.0", id: req.id, error: { code: -32005, message: "Node is behind" } };
          }
          if (primarySendAttempt >= 3) confirmed = true;
        } else {
          secondarySendAttempt += 1;
          sentSecondary.push(tx);
          if (secondarySendAttempt === 2) {
            return { status: 503 };
          }
        }
        return { jsonrpc: "2.0", id: req.id, result: sig };
      }
      if (req.method === "getSignatureStatuses") {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            context: { slot: SLOT },
            value: [confirmed ? { slot: SLOT, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null],
          },
        };
      }
      if (req.method === "getEpochInfo") {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: { absoluteSlot: SLOT, blockHeight: 1_000, epoch: 900, slotIndex: 100, slotsInEpoch: 432_000 },
        };
      }
      throw new Error(`Unexpected RPC method: ${req.method}`);
    };
    const out = handleOne(body);
    if ("status" in out) return new Response("unavailable", { status: out.status });
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const engine = createLiveEngine([A, B], {
    fetch: mockFetch,
    resendIntervalMs: 15,
    pollIntervalMs: 10,
    expiryPollIntervalMs: 20,
    confirmTimeoutMs: 500,
  });

  const firstSig = await engine.send(signedB64);
  assert.equal(firstSig, sig);
  const decision = await engine.decideSignature!(sig, 1_050, { signedB64 });
  assert.equal(decision.state, "confirmed");
  assert.ok(sentPrimary.length >= 3, `expected >= 3 primary sends, got ${sentPrimary.length}`);
  assert.ok(sentSecondary.length >= 3, `expected >= 3 secondary sends, got ${sentSecondary.length}`);
  assert.ok(sentPrimary.every((b) => b === signedB64), "primary must always receive identical signed bytes");
  assert.ok(sentSecondary.every((b) => b === signedB64), "secondary must always receive identical signed bytes");
  assert.ok((decision.broadcast?.resendErrors ?? 0) >= 2, `expected ignored resend errors counted, got ${decision.broadcast?.resendErrors}`);

  // Confirm rebroadcast stops cleanly once decided.
  const countAfterDecision = sentPrimary.length + sentSecondary.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sentPrimary.length + sentSecondary.length, countAfterDecision);
});

test("FIX-SEND: createLiveEngine handles secondary refusing sendTransaction, primary failing while secondary accepts, and all-fail first round", async () => {
  const sig = "5".repeat(88);
  const signedB64 = Buffer.from("signed-wire-bytes-v2").toString("base64");

  // Case 1: secondary returns -32601 (Method not allowed) -> first send succeeds, secondary skipped on subsequent re-sends.
  {
    let primarySends = 0;
    let secondarySends = 0;
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isA = url.startsWith(A);
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "sendTransaction") {
        if (isA) {
          primarySends += 1;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: sig }), { status: 200 });
        }
        secondarySends += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not allowed" } }), { status: 200 });
      }
      if (req.method === "getSignatureStatuses") {
        const landed = primarySends >= 3;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { context: { slot: SLOT }, value: [landed ? { slot: SLOT, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null] },
        }), { status: 200 });
      }
      if (req.method === "getEpochInfo") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { absoluteSlot: SLOT, blockHeight: 1_000, epoch: 900, slotIndex: 100, slotsInEpoch: 432_000 },
        }), { status: 200 });
      }
      throw new Error(`Unexpected ${req.method}`);
    }) as typeof fetch;

    const engine = createLiveEngine([A, B], {
      fetch: mockFetch,
      resendIntervalMs: 12,
      pollIntervalMs: 8,
      expiryPollIntervalMs: 16,
      confirmTimeoutMs: 400,
    });
    assert.equal(await engine.send(signedB64), sig);
    const dec = await engine.decideSignature!(sig, 1_050, { signedB64 });
    assert.equal(dec.state, "confirmed");
    assert.ok(primarySends >= 3);
    assert.equal(secondarySends, 1, "secondary refusing sendTransaction must not be spammed on re-sends");
    assert.equal(dec.broadcast?.secondaryUnsupported, true);
  }

  // Case 2: primary refuses (-32002) while secondary accepts -> NOT a failure.
  {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isA = url.startsWith(A);
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "sendTransaction") {
        if (isA) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32002, message: "Simulation failed" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: sig }), { status: 200 });
      }
      throw new Error(`Unexpected ${req.method}`);
    }) as typeof fetch;

    const engine = createLiveEngine([A, B], { fetch: mockFetch });
    assert.equal(await engine.send(signedB64), sig);
  }

  // Case 3: primary returns -32002 AND secondary refuses sendTransaction (-32601) -> throws primary RpcError(-32002).
  {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isA = url.startsWith(A);
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "sendTransaction") {
        if (isA) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32002, message: "Transaction simulation failed: custom error" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not allowed" } }), { status: 200 });
      }
      throw new Error(`Unexpected ${req.method}`);
    }) as typeof fetch;

    const engine = createLiveEngine([A, B], { fetch: mockFetch });
    await assert.rejects(
      engine.send(signedB64),
      (e: unknown) => e instanceof RpcError && e.code === -32002,
    );
  }
});

test("FIX-SEND: two-endpoint expiry never triggers when only one endpoint passes lastValidBlockHeight or when boundary history recheck confirms", async () => {
  const sig = "6".repeat(88);

  // Only endpoint A passes lastValidBlockHeight while B is still at 1040 -> must stay undecided.
  {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const isA = url.startsWith(A);
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getSignatureStatuses") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: SLOT }, value: [null] } }), { status: 200 });
      }
      if (req.method === "getEpochInfo") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { absoluteSlot: SLOT, blockHeight: isA ? 1_060 : 1_040, epoch: 900, slotIndex: 100, slotsInEpoch: 432_000 },
        }), { status: 200 });
      }
      throw new Error(`Unexpected ${req.method}`);
    }) as typeof fetch;

    const engine = createLiveEngine([A, B], { fetch: mockFetch, pollIntervalMs: 10, expiryPollIntervalMs: 15, confirmTimeoutMs: 70 });
    assert.equal((await engine.decideSignature!(sig, 1_050)).state, "undecided");
  }

  // Both pass lastValidBlockHeight, then the mandatory post-expiry history recheck finds confirmed -> must return confirmed!
  {
    let epochChecked = false;
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.method === "getSignatureStatuses") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            context: { slot: SLOT },
            value: [epochChecked ? { slot: SLOT, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null],
          },
        }), { status: 200 });
      }
      if (req.method === "getEpochInfo") {
        epochChecked = true;
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { absoluteSlot: SLOT, blockHeight: 1_060, epoch: 900, slotIndex: 100, slotsInEpoch: 432_000 },
        }), { status: 200 });
      }
      throw new Error(`Unexpected ${req.method}`);
    }) as typeof fetch;

    const engine = createLiveEngine([A, B], { fetch: mockFetch, pollIntervalMs: 10, expiryPollIntervalMs: 15, confirmTimeoutMs: 200 });
    assert.equal((await engine.decideSignature!(sig, 1_050)).state, "confirmed");
  }
});

// The packet was created outside OpenSquadron. Decode it from the same two-endpoint
// account reader used by the production signer, including the complete spending limits.
function newMember(key: PublicKey, mask: number): squads.generated.ConfigAction {
  return { __kind: "AddMember", newMember: { key, permissions: { mask } } };
}
function directSpend(members: PublicKey[], destinations: PublicKey[] = []): squads.generated.ConfigAction {
  return { __kind: "AddSpendingLimit", createKey: Keypair.generate().publicKey, vaultIndex: 0, mint: PublicKey.default,
    amount: 500_000_000n as never, period: squads.types.Period.Day, members, destinations };
}

test("external grants derive all recipients and permissions from verified bytes, never labels", async () => {
  const w = world(), next = new PublicKey(key()), agent = w.other.publicKey;
  configTransaction(w, 1n, [newMember(next, 6), directSpend([w.human.publicKey, agent], [next])]);
  const r = await readOk(w, "1");
  const keys = [next, w.human.publicKey, agent].map(k => k.toBase58());
  assert.deepEqual(grantKeys("approve", r), keys);
  assert.equal(permissionsFor(r, next.toBase58()), "Vote · Execute");
  assert.equal(permissionsFor(r, agent.toBase58()), "Spend directly");
  const changed = { ...r, actions: r.actions.map(a => ({ ...a, after: "No change" })) };
  for (const verb of ["approve", "approveAndExecute", "execute"] as const) {
    for (const known of keys) {
      assert.equal(accessProblem(verb, changed, () => ({ known: [known], reviewed: true })), AGENT_ACCESS_BLOCK);
    }
    assert.equal(accessProblem(verb, r), REVIEW_ACCESS);
    assert.equal(accessProblem(verb, r, () => { throw new Error(); }), REVIEW_ACCESS);
    assert.equal(accessProblem(verb, { ...r, configActions: [] }), UNREADABLE_ACCESS);
    assert.equal(accessProblem(verb, { ...r, configActions: r.configActions!.slice(0, 1) }), UNREADABLE_ACCESS);
  }
  assert.equal(sameShown("approve", r, { ...r, initiators: [] }), false);
  assert.equal(sameShown("execute", r, { ...r, configActions: [] }), false);
  assert.equal(sameShown("approve", r, { ...r, voters: r.voters.slice(1) }), false);
  w.pair.second = (address, raw) => address === transactionPda(w.multisig, "1") ? null : raw;
  assert.equal((await engineFor(w).read(w.multisig, "1")).kind, "mismatch");
});

function authorityFlow(w: World, action: SheetAction, opts: {
  review?: GrantReview;
  beforeSign?: () => void; afterSign?: () => void; afterPersist?: () => void; storageFailure?: boolean;
} = {}) {
  const signer = w.human.publicKey.toBase58(), now = () => Number(NOW_S) * 1000;
  const engine = createSignEngine({ rpc: w.pair, readers: w.pair.readers(), decode: livePayloadDecoder, now });
  const count = { signed: 0, sent: 0, status: 0, network: 0 };
  const storage = new Map<string, string>();
  const store = new PendingStore({ now, locks: null, storage: {
    getItem(k) { return storage.get(k) ?? null; },
    setItem(k, v) {
      if (opts.storageFailure && count.signed && k.startsWith("opensquadron.sign.pending.v1:")) throw new Error("Quota");
      storage.set(k, v);
      if (count.signed && k.startsWith("opensquadron.sign.pending.v1:")) opts.afterPersist?.();
    },
    removeItem(k) { storage.delete(k); },
  } });
  engine.send = async () => { count.sent++; return "Local acceptance"; };
  engine.decideSignature = async (signature, _, options) => {
    count.status++;
    if (options?.signedB64) return { state: "undecided", message: "Check again" };
    return { state: "confirmed", status: { signature, slot: SLOT, err: null, confirmationStatus: "confirmed" } };
  };
  const ctrl = createSignFlowController({
    engine, store, multisig: w.multisig, index: "1", action, signer, now, postLandingDelaysMs: [],
    recovery: { network: "mainnet-beta", async verify() { count.network++; } },
    ...(opts.review ? { grantReview: opts.review } : {}),
    onPhase() {},
    async signTransaction(tx) {
      opts.beforeSign?.();
      return walletHandoff(tx, async current => {
        count.signed++;
        current.sign([w.human]);
        opts.afterSign?.();
        return current;
      })();
    },
  });
  return { ctrl, count, store, signer, async hold() {
    await ctrl.start();
    const state = ctrl.phase();
    assert.equal(state.p, "ready", state.p === "blocked" ? JSON.stringify(state.block) : state.p === "error" ? state.message : state.p);
    await ctrl.confirm();
    return ctrl.phase();
  } };
}

for (const [action, bits] of [["approve", 2], ["approveAndExecute", 4], ["execute", 7]] as const) {
  test("external grants stop " + action + " to a known nonmember despite manual confirmation", async () => {
    const w = world(), registered = new PublicKey(key());
    configTransaction(w, 1n, [newMember(registered, bits)]);
    if (action !== "execute") proposal(w, 1n);
    const f = authorityFlow(w, action, { review: () => ({ known: [registered.toBase58()], reviewed: true }) });
    const result = await f.hold();
    assert.equal(result.p === "failed" && result.message, AGENT_ACCESS_BLOCK);
    assert.deepEqual([f.count.signed, f.count.sent, f.count.status], [0, 0, 0]);
    f.ctrl.dispose();
  });
}

test("external grants refuse an agent among direct spenders and allow it as a destination only", async () => {
  for (const included of [true, false]) {
    const w = world(), registered = w.other.publicKey;
    configTransaction(w, 1n, [directSpend(included ? [w.human.publicKey, registered] : [w.human.publicKey], [registered])]);
    proposal(w, 1n);
    const f = authorityFlow(w, "approve", { review: () => ({ known: [registered.toBase58()], reviewed: true }) });
    const result = await f.hold();
    if (included) assert.equal(result.p === "failed" && result.message, AGENT_ACCESS_BLOCK);
    else assert.equal(result.p, "unsettled");
    assert.deepEqual([f.count.signed, f.count.sent], included ? [0, 0] : [1, 1]);
    f.ctrl.dispose();
  }
});

test("external grants preserve proposal-only additions, revocations, rejection and cancellation without any directory", async () => {
  for (const verb of ["propose", "revoke member", "revoke spending", "reject", "cancel"] as const) {
    const w = world(), known = new PublicKey(key()), target = w.other.publicKey;
    const change: squads.generated.ConfigAction = verb === "propose" ? newMember(known, 1)
      : verb === "revoke member" ? { __kind: "RemoveMember", oldMember: target }
      : verb === "revoke spending" ? { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(spendingLimit(w, [target])) }
      : newMember(known, 7);
    configTransaction(w, 1n, [change]);
    if (verb !== "cancel") proposal(w, 1n);
    for (const key of [known, target]) rememberAgent({ multisig: w.multisig, network: "mainnet-beta", origin: A }, key.toBase58());
    let consulted = false;
    const f = authorityFlow(w, verb === "cancel" || verb === "reject" ? verb : "approve",
      { review: () => { consulted = true; return null; } });
    const result = await f.hold();
    assert.equal(result.p, "unsettled", verb);
    assert.deepEqual([consulted, f.count.signed, f.count.sent], [false, 1, 1]);
    f.ctrl.dispose();
  }
});

for (const step of ["missing", "unreviewed", "handoff", "wallet", "receipt"] as const) {
  test("external grants require current permission review at " + step, async () => {
    const w = world(), target = new PublicKey(key());
    configTransaction(w, 1n, [newMember(target, 7)]);
    proposal(w, 1n);
    const observe = () => rememberAgent({ multisig: w.multisig, network: "mainnet-beta", origin: A }, target.toBase58());
    const f = authorityFlow(w, "approve", {
      ...(step === "missing" ? {} : { review: () => ({ known: [], reviewed: step !== "unreviewed" }) }),
      ...(step === "handoff" ? { beforeSign: observe } : step === "wallet" ? { afterSign: observe }
        : step === "receipt" ? { afterPersist: observe } : {}),
    });
    const result = await f.hold();
    assert.equal(result.p, "failed");
    if (result.p === "failed") assert.match(result.message, /Review|OpenSquadron/);
    assert.deepEqual([f.count.signed, f.count.sent, f.count.status], [step === "wallet" || step === "receipt" ? 1 : 0, 0, 0]);
    assert.equal(f.store.lookup(w.multisig, "1", "approve", f.signer, Number(NOW_S) * 1000).status, "none");
    f.ctrl.dispose();
  });
}

test("external grants recover a submitted signature even when a registration appears later", async () => {
  const w = world(), target = new PublicKey(key());
  configTransaction(w, 1n, [newMember(target, 3)]);
  proposal(w, 1n);
  let eligible = true;
  const f = authorityFlow(w, "approve", { review: () => eligible ? { known: [], reviewed: true } : null });
  assert.equal((await f.hold()).p, "unsettled");
  eligible = false;
  rememberAgent({ multisig: w.multisig, network: "mainnet-beta", origin: A }, target.toBase58());
  await f.ctrl.retry();
  assert.equal(f.ctrl.phase().p, "done");
  assert.deepEqual([f.count.signed, f.count.sent, f.count.status], [1, 1, 2]);
  assert.ok(f.count.network >= 3);
  f.ctrl.dispose();
});

test("external grants discard an unsent permission change when receipt persistence fails", async () => {
  const w = world(), target = new PublicKey(key());
  configTransaction(w, 1n, [newMember(target, 7)]);
  proposal(w, 1n);
  const f = authorityFlow(w, "approve", { review: () => ({ known: [], reviewed: true }), storageFailure: true });
  const result = await f.hold();
  assert.equal(result.p === "blocked" && result.block.kind, "pendingPersist");
  assert.equal(f.store.lookup(w.multisig, "1", "approve", f.signer, Number(NOW_S) * 1000).status, "none");
  await f.ctrl.continueMemoryOnly();
  assert.equal(f.ctrl.phase().p, "ready");
  assert.deepEqual([f.count.signed, f.count.sent], [1, 0]);
  f.ctrl.dispose();
});

test("external grants stop a signed vote if the roster changes only in proposal rights", async () => {
  const w = world();
  const snapshot = squadronSnapshot((await w.pair.getAccount(w.multisig))!, []);
  configTransaction(w, 1n, [newMember(new PublicKey(key()), 3)]);
  proposal(w, 1n);
  const f = authorityFlow(w, "approve", { review: () => ({ known: [], reviewed: true }), afterSign() {
    w.pair.store.set(w.multisig, { owner: SQUADS, data: writeMultisig({
      createKey: snapshot.createKey, configAuthority: null, threshold: 1, timeLockSec: 0,
      transactionIndex: 3n, staleTransactionIndex: 0n, rentCollector: null, bump: 255,
      members: [{ key: w.human.publicKey.toBase58(), mask: 7 }, { key: w.other.publicKey.toBase58(), mask: 6 }],
    }) });
  } });
  const result = await f.hold();
  assert.equal(result.p, "failed");
  if (result.p === "failed") assert.match(result.message, /proposal or signing details changed/);
  assert.deepEqual([f.count.signed, f.count.sent, f.count.status], [1, 0, 0]);
  f.ctrl.dispose();
});


/** A canonical three-account batch header. No child approval or payment instruction is involved. */
function batchWorld(state: "active" | "approved", opts: { short?: boolean; stale?: boolean; noVote?: boolean } = {}) {
  const w = world();
  const index = 1n;
  const multisigPda = new PublicKey(w.multisig);
  const [ms] = squads.accounts.Multisig.deserialize(Buffer.from(w.pair.store.get(w.multisig)!.data));
  const members = [w.human.publicKey, w.other.publicKey]
    .sort((a, b) => Buffer.compare(a.toBuffer(), b.toBuffer()));
  const [, mBump] = squads.getMultisigPda({ createKey: ms.createKey });
  const [prop, pBump] = squads.getProposalPda({ multisigPda, transactionIndex: index });
  const [parent, bump] = squads.getTransactionPda({ multisigPda, index });
  const [, vaultBump] = squads.getVaultPda({ multisigPda, index: 3 });
  w.pair.store.set(w.multisig, { owner: SQUADS, data: writeMultisig({
    createKey: ms.createKey.toBase58(), configAuthority: null, threshold: opts.noVote ? 1 : 2, timeLockSec: 60,
    transactionIndex: 3n, staleTransactionIndex: opts.stale ? 2n : 0n, rentCollector: null, bump: mBump,
    members: members.map(k => ({ key: k.toBase58(), mask: opts.noVote && k.equals(w.human.publicKey) ? 1 : 7 })),
  }) });
  const votes = state === "active" ? [w.human.publicKey] : opts.noVote ? [w.other.publicKey] : members;
  const payload = writeProposal({
    multisig: w.multisig, transactionIndex: index, status: state, timestamp: NOW_S - 60n, bump: pBump,
    approved: votes.map(k => k.toBase58()), rejected: [], cancelled: [],
  });
  const padded = new Uint8Array(70 + 96 * members.length);
  padded.set(payload);
  w.pair.store.set(prop.toBase58(), { owner: SQUADS, data: opts.short ? payload : padded });
  const advance = (executed: number) => {
    const data = squads.accounts.Batch.fromArgs({
      multisig: multisigPda, index: index as never, creator: w.other.publicKey, vaultIndex: 3, vaultBump, bump,
      size: 7, executedTransactionIndex: executed,
    }).serialize()[0];
    w.pair.store.set(parent.toBase58(), { owner: SQUADS, data });
  };
  advance(state === "approved" ? 3 : 0);
  return { ...w, advance, parent: parent.toBase58(), signer: w.human.publicKey.toBase58() };
}

for (const [state, action] of [["active", "reject"], ["approved", "cancel"]] as const) {
  test("batch header review verifies progress and prepares only " + action, async () => {
    const w = batchWorld(state);
    const read = await readOk(w, "1");
    assert.equal(read.txKind, "batch");
    assert.equal(read.vaultIndex, 3);
    assert.equal(read.batch?.size, 7);
    assert.equal(read.batch?.executed, action === "cancel" ? 3 : 0);
    assert.deepEqual(read.actions, []);
    assert.equal(blockFor(action, read, w.signer, Number(NOW_S) * 1000), null);
    for (const other of ["approve", "approveAndExecute", "execute", action === "cancel" ? "reject" : "cancel"] as const) {
      assert.ok(blockFor(other, read, w.signer, Date.now()));
      await assert.rejects(engineFor(w).prepare(other, read, w.signer));
    }
    const f = authorityFlow(w, action);
    try {
      assert.equal((await f.hold()).p, "unsettled");
      assert.deepEqual([f.count.signed, f.count.sent], [1, 1]);
    } finally { f.ctrl.dispose(); }
  });
}


test("batch review refuses wrong ownership, disagreement and altered header receipts", async () => {
  const w = batchWorld("approved");
  w.pair.second = (address, raw) => address === w.parent ? null : raw;
  assert.equal((await engineFor(w).read(w.multisig, "1")).kind, "mismatch");
  w.pair.second = undefined;
  const stored = w.pair.store.get(w.parent)!;
  w.pair.store.set(w.parent, { ...stored, owner: TOKEN });
  await assert.rejects(readOk(w, "1"), /owner|program/i);
  w.pair.store.set(w.parent, stored);
  const read = w.pair.readVerified.bind(w.pair);
  w.pair.readVerified = async (...args) => {
    const value = await read(...args);
    value.read.accounts[0]!.dataHash = "a".repeat(64);
    return value;
  };
  await assert.rejects(readOk(w, "1"), /receipt/i);
});

test("stale approved batches still permit a cancellation, while active stale ones cannot receive a rejection", async () => {
  const after = batchWorld("approved", { stale: true });
  const approved = await readOk(after, "1");
  assert.equal(approved.stale, true);
  assert.equal(blockFor("cancel", approved, after.signer, Date.now()), null);
  await engineFor(after).prepare("cancel", approved, after.signer);
  const before = batchWorld("active", { stale: true });
  const active = await readOk(before, "1");
  assert.ok(blockFor("reject", active, before.signer, Date.now()));
  await assert.rejects(engineFor(before).prepare("reject", active, before.signer));
});

for (const scenario of ["cannot vote", "extra rent", "known agent", "denied by snapshot"] as const) {
  test("batch cancellation stays closed for " + scenario, async () => {
    const w = batchWorld("approved", { short: scenario === "extra rent", noVote: scenario === "cannot vote" });
    if (scenario === "known agent") rememberAgent({ network: "mainnet-beta", multisig: w.multisig, origin: A }, w.signer);
    const f = authorityFlow(w, "cancel", {
      review: () => ({ reviewed: true, known: scenario === "denied by snapshot" ? [w.signer] : [] }),
    });
    try {
      await f.ctrl.start();
      const phase = f.ctrl.phase();
      assert.equal(phase.p, "blocked");
      if (scenario === "extra rent") assert.match(JSON.stringify(phase.block), /rent/);
      await f.ctrl.confirm();
      assert.deepEqual([f.count.signed, f.count.sent], [0, 0]);
    } finally { f.ctrl.dispose(); }
  });
}

test("a changed batch makes the original hold invalid even with the same proposal status", async () => {
  const w = batchWorld("approved");
  const before = await readOk(w, "1");
  w.advance(4);
  const after = await readOk(w, "1");
  assert.equal(after.status, before.status);
  assert.equal(sameShown("cancel", before, after), false);
  await assert.rejects(engineFor(w).prepare("cancel", before, w.signer));
  const changed = structuredClone(after);
  changed.batch!.reviewed.accounts[1]!.dataHash = "b".repeat(64);
  assert.equal(sameShown("cancel", after, changed), false);
});

for (const event of ["before hold", "progress in wallet", "new role at handoff", "new role in wallet", "new role at persistence", "storage refused"] as const) {
  test("no batch signature can leave the device after " + event, async () => {
    const w = batchWorld("approved");
    const flag = () => rememberAgent({ network: "mainnet-beta", multisig: w.multisig, origin: A }, w.signer);
    const f = authorityFlow(w, "cancel", {
      beforeSign: event === "new role at handoff" ? flag : undefined,
      afterSign: event === "progress in wallet" ? () => w.advance(4) : event === "new role in wallet" ? flag : undefined,
      afterPersist: event === "new role at persistence" ? flag : undefined,
      storageFailure: event === "storage refused",
    });
    try {
      if (event === "before hold") {
        await f.ctrl.start();
        assert.equal(f.ctrl.phase().p, "ready");
        w.advance(4);
        await f.ctrl.confirm();
        const phase = f.ctrl.phase();
        assert.equal(phase.p, "ready");
        assert.equal(phase.changed, true);
        assert.equal(phase.read.batch?.executed, 4);
      } else await f.hold();
      assert.equal(f.count.sent, 0);
      assert.equal(f.count.signed, ["before hold", "new role at handoff"].includes(event) ? 0 : 1);
      assert.equal(f.store.lookup(w.multisig, "1", "cancel", w.signer, Number(NOW_S) * 1000).status, "none");
    } finally { f.ctrl.dispose(); }
  });
}
