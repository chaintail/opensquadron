import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { CLOCK_SYSVAR, signingLookupTable, SolanaRpc } from "@opensquadron/solana";
import { sha256Hex } from "@opensquadron/txcheck";
import { checkRequest } from "./request.ts";
import { readPasted } from "./parse.ts";
import { analyse, carriedActions, ImportStop, planImport, prepareImport, recheckImport, resolveSource, simulateImport, startAnalysis } from "./plan.ts";
import { lookupFixture, lookupInput as input } from "./check/lookupFixture.ts";
import fixture from "./check/site-payments-lookups.json" with { type: "json" };

const { multisig, vaultIndex, vault } = fixture;
const app = { multisig, vaultIndex, vaultAddress: vault, origin: "https://payments.example" };

function pending(transaction = fixture.sol.transaction) {
  const request = checkRequest({ ...app, transaction }, "mainnet-beta");
  assert.ok(request.ok);
  const result = startAnalysis(request.pasted, multisig, vaultIndex);
  assert.ok("requiresLookup" in result);
  return result;
}

function mutate(modify: (tx: VersionedTransaction) => void) {
  const tx = VersionedTransaction.deserialize(Buffer.from(fixture.sol.transaction, "base64"));
  modify(tx);
  return Buffer.from(tx.serialize()).toString("base64");
}

function editData(row: { dataB64: string }, update: (data: Buffer) => void) {
  const data = Buffer.from(row.dataB64, "base64");
  update(data);
  row.dataB64 = data.toString("base64");
}

type Local = ReturnType<typeof lookupFixture>;
const first = (f: Local) => f.info.get(fixture.tables[0]!.address)!;

for (const scenario of ["sol", "mixed"] as const) {
  test(`two verified lookup tables bind every loaded ${scenario} payment from request to final check`, async () => {
    const local = lookupFixture();
    const { rpc, calls } = local;
    const packet = fixture[scenario];
    const source = pending(packet.transaction);
    assert.equal(source.sourceHash, packet.messageSha256);
    assert.equal(sha256Hex(Buffer.from(packet.transaction, "base64")), packet.transactionSha256);
    const original = await resolveSource(rpc, input, source);
    assert.equal(original.payloadHash, packet.inlineCompactSha256);
    assert.equal(original.lookupPayloadHash, packet.lookupCompactSha256);
    assert.deepEqual(original.lookups!.entries.map(e => ({ table: e.address,
      writable: e.writable.map(a => a.index), readonly: e.readonly.map(a => a.index) })), packet.lookups);
    assert.deepEqual(original.lookups!.entries.map(e => e.dataHash), fixture.tables.map(row => row.dataHash));
    const planned = await planImport(rpc, input, original);
    assert.deepEqual(planned.plan.lookupTables, fixture.tables.map(t => t.address));
    assert.deepEqual(planned.recipients.map(r => r.owner),
      scenario === "sol" ? fixture.sol.payments.map(p => p.recipient) : fixture.mixed.payments.map(p => p.owner));
    const check = await simulateImport(rpc, planned, input.creator);
    assert.equal(check.verdict, "confirmed");
    const made = await prepareImport(rpc, input, planned, false);
    assert.ok(made.ok);
    assert.ok(carriedActions(made.value, planned));
    assert.equal(made.value.intent.payloadHash, packet.inlineCompactSha256);
    const before = calls.clocks.length;
    await recheckImport(rpc, input, planned, false, check, made.value);
    assert.equal(calls.clocks.length, before + 2);
    assert.ok(calls.clocks.length >= 4);
    assert.ok(calls.tables.filter(floor => floor >= 4000).length >= 4);
    assert.deepEqual(local.bank.sent, []);
  });
}

test("a lookup source cannot be synchronously decoded, signed, or accepted with another payer", () => {
  const tx = VersionedTransaction.deserialize(Buffer.from(fixture.sol.transaction, "base64"));
  assert.throws(() => analyse(tx.message, multisig, vaultIndex), { code: "lookupTables" });
  for (const change of [(tx: VersionedTransaction) => { tx.signatures[0]![0] = 1; },
    (tx: VersionedTransaction) => { tx.message.staticAccountKeys[0] = new PublicKey(input.creator); }]) {
    const transaction = mutate(change);
    assert.equal(checkRequest({ ...app, transaction }, "mainnet-beta").ok, false);
    const pasted = readPasted(transaction);
    assert.ok(pasted.kind === "ok");
    assert.throws(() => startAnalysis(pasted, multisig, vaultIndex), ImportStop);
  }
});

for (const [name, change] of [
  ["duplicate table", tx => { tx.message.addressTableLookups[1]!.accountKey = tx.message.addressTableLookups[0]!.accountKey; }],
  ["duplicate index", tx => { tx.message.addressTableLookups[0]!.writableIndexes.fill(0); }],
  ["index in both privilege classes", tx => { tx.message.addressTableLookups[0]!.readonlyIndexes.push(tx.message.addressTableLookups[0]!.writableIndexes[0]!); }],
  ["table ID used as a static key", tx => { tx.message.addressTableLookups[0]!.accountKey = new PublicKey(vault); }],
  ["unreferenced loaded address", tx => { tx.message.addressTableLookups[1]!.readonlyIndexes.push(1); }],
] as [string, (tx: VersionedTransaction) => void][]) {
  test("refuses ambiguous " + name + " before table reads", () => {
    assert.throws(() => pending(mutate(change)), ImportStop);
  });
}

for (const [name, change, error] of [
  ["missing", ({ info }) => { info.clear(); }, /missing or closed/],
  ["closed", f => { first(f).lamports = "0"; }, /missing or closed/],
  ["wrong owner", f => { first(f).owner = vault; }, /invalid/],
  ["executable", f => { first(f).executable = true; }, /invalid/],
  ["bad state tag", f => editData(first(f), b => b.writeUInt32LE(0)), /invalid/],
  ["deactivated", f => editData(first(f), b => b.writeBigUInt64LE(5000n, 4)), /deactivated/],
  ["extended in the future", f => editData(first(f), b => b.writeBigUInt64LE(4001n, 12)), /out of date/],
  ["newly added in this slot", f => editData(first(f), b => b.writeBigUInt64LE(4000n, 12)), /just added/],
  ["old response", f => { first(f).slot = 3999; }, /out of date/],
  ["stale paired clock", f => {
    const clock = f.rpc.readClock;
    f.rpc.readClock = async o => { const row = await clock(o); row.clock!.unixTimestamp -= 3600; return row; };
  }, /out of date/],
  ["duplicate resolved addresses", f => editData(first(f), b => b.copy(b, 56 + 3*32, 56 + 32, 56 + 2*32)), /overlap/],
  ["multisig among loaded addresses", f => editData(first(f), b => b.set(new PublicKey(multisig).toBytes(), 56 + 32)), /overlap/],
  ["vault among loaded addresses", f => editData(first(f), b => b.set(new PublicKey(vault).toBytes(), 56 + 32)), /overlap/],
  ["unmatched provider bytes", f => {
    const read = f.rpc.readVerified;
    f.rpc.readVerified = async (keys, o) => { const b = await read(keys, o); b.read.match = false; return b; };
  }, /endpoint|disagree|mismatch/i],
  ["wrong evidence", f => {
    const read = f.rpc.readVerified;
    f.rpc.readVerified = async (keys, o) => { const b = await read(keys, o); b.read.accounts[0]!.dataHash = "0".repeat(64); return b; };
  }, /verify/],
  ["unrelated endpoints", f => {
    const read = f.rpc.readVerified;
    f.rpc.readVerified = async (keys, o) => { const b = await read(keys, o); b.read.endpoints[1] = "https://send-c.test"; return b; };
  }, /endpoint|disagree|mismatch/i],
] as [string, (f: Local) => void, RegExp][]) {
  test("stops a lookup with " + name, async () => {
    const f = lookupFixture();
    change(f);
    await assert.rejects(resolveSource(f.rpc, input, pending()), error);
    assert.equal(f.calls.simulated, 0);
  });
}

test("a same-slot extension only permits references to entries active before it", async () => {
  const f = lookupFixture();
  editData(first(f), b => { b.writeBigUInt64LE(4000n, 12); b[20] = 4; });
  await resolveSource(f.rpc, input, pending());
  await assert.rejects(resolveSource(f.rpc, input, pending(fixture.mixed.transaction)), /just added/);
});

test("an out-of-range index or changed source can never turn into a new payment", async () => {
  const f = lookupFixture();
  const wrong = mutate(tx => { tx.message.addressTableLookups[0]!.writableIndexes[0] = 255; });
  await assert.rejects(resolveSource(f.rpc, input, pending(wrong)), /invalid/);
  const source = pending();
  source.source[1] = 7;
  await assert.rejects(resolveSource(f.rpc, input, source), { code: "changed" });
});

test("the full table bytes are pinned across discovery, review, hold and release", async () => {
  const f = lookupFixture();
  const { rpc } = f;
  const source = await resolveSource(rpc, input, pending());
  const table = first(f);
  const original = table.dataB64;
  const drift = () => editData(table, b => { b[56] = b[56]! ^ 1; }); // Unused index.
  drift();
  await assert.rejects(planImport(rpc, input, source), /lookup table changed/i);
  table.dataB64 = original;
  const planned = await planImport(rpc, input, source);
  drift();
  await assert.rejects(prepareImport(rpc, input, planned, false), /lookup table changed/i);
  table.dataB64 = original;
  const check = await simulateImport(rpc, planned, input.creator);
  const made = await prepareImport(rpc, input, planned, false);
  assert.ok(made.ok);
  drift();
  await assert.rejects(recheckImport(rpc, input, planned, false, check, made.value), /lookup table changed/i);
  assert.equal(f.bank.sent.length, 0);
});

test("when static keys exceed the packet limit, only the independently verified indexed encoding can pass", async () => {
  const f = lookupFixture();
  const { rpc } = f;
  const table = first(f);
  const keys = Array.from({ length: 20 }, (_, i) => new PublicKey(Uint8Array.from({ length: 32 }, (_, n) => 80 + i + n)));
  table.dataB64 = Buffer.concat([Buffer.from(table.dataB64, "base64").subarray(0, 56), ...keys.map(k => k.toBuffer())]).toString("base64");
  const payerKey = new PublicKey(vault);
  const message = new TransactionMessage({
    payerKey, recentBlockhash: PublicKey.default.toBase58(),
    instructions: keys.map((toPubkey, i) => SystemProgram.transfer({ fromPubkey: payerKey, toPubkey, lamports: BigInt(i + 1) })),
  }).compileToV0Message([signingLookupTable(table, table.address)]);
  const wire = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
  const analysis = await resolveSource(rpc, input, pending(wire));
  const planned = await planImport(rpc, input, analysis);
  const check = await simulateImport(rpc, planned, input.creator);
  assert.equal(check.verdict, "confirmed");
  const made = await prepareImport(rpc, input, planned, false);
  assert.ok(made.ok);
  assert.equal(made.value.intent.payloadHash, analysis.lookupPayloadHash);
  assert.notEqual(made.value.intent.payloadHash, analysis.payloadHash);
  assert.equal(carriedActions(made.value, planned)!.actions.length, keys.length);
  await recheckImport(rpc, input, planned, false, check, made.value);
  assert.equal(f.bank.sent.length, 0);
});

test("the last paired read vetoes a table changed during simulation", async () => {
  const f = lookupFixture();
  const { rpc } = f;
  const original = await resolveSource(rpc, input, pending());
  const planned = await planImport(rpc, input, original);
  const check = await simulateImport(rpc, planned, input.creator);
  const made = await prepareImport(rpc, input, planned, false);
  assert.ok(made.ok);
  const simulate = rpc.simulate;
  rpc.simulate = async (tx, o) => {
    const result = await simulate(tx, o);
    if (tx === made.value.prepared.txB64) first(f).lamports = "5000000";
    return result;
  };
  await assert.rejects(recheckImport(rpc, input, planned, false, check, made.value), /lookup table changed/i);
  assert.equal(f.bank.sent.length, 0);
});

test("a lookup cannot be used to disguise a new program, a changed address permission or a second signer", async () => {
  const { rpc } = lookupFixture();
  const program = mutate(tx => { tx.message.staticAccountKeys[1] = new PublicKey(input.creator); });
  await assert.rejects(resolveSource(rpc, input, pending(program)), /checked token transfers/);
  const flags = mutate(tx => {
    const ref = tx.message.addressTableLookups[0]!;
    ref.readonlyIndexes.push(ref.writableIndexes.pop()!);
  });
  await assert.rejects(resolveSource(rpc, input, pending(flags)), ImportStop);
  const signer = mutate(tx => {
    tx.message.header.numRequiredSignatures = 2;
    tx.message.header.numReadonlyUnsignedAccounts = 0;
    tx.signatures.push(new Uint8Array(64));
  });
  assert.equal(checkRequest({ ...app, transaction: signer }, "mainnet-beta").ok, false);
});

test("an altered in-memory lookup cannot change the simulation target during review", async () => {
  const { rpc } = lookupFixture();
  const analysis = await resolveSource(rpc, input, pending());
  analysis.lookups!.tables[0]!.state.addresses[1] = new PublicKey(input.creator);
  await assert.rejects(planImport(rpc, input, analysis), /lookup table changed/i);
});

test("the paired RPC client rereads both providers immediately and rejects a single stale or changed leg", async () => {
  const pair = ["https://first.example/", "https://second.example/"];
  const calls: { endpoint: string; clock: boolean; floor: number }[] = [];
  let mode: "fresh" | "changed" | "behind" | "warming" | "active" = "fresh";
  type Request = { id: number; method: string; params: [string[], { commitment: string; minContextSlot?: number }] };
  const rpc = new SolanaRpc(pair, { retries: 0, retryDelayMs: 0, slotBehindDelaysMs: [], fetch: async (url, init) => {
    const body: Request | Request[] = JSON.parse(String(init?.body));
    const endpoint = String(url);
    assert.ok(pair.includes(endpoint));
    function reply({ id, method, params }: Request) {
      assert.equal(method, "getMultipleAccounts");
      const [keys, options] = params;
      const clock = keys[0] === CLOCK_SYSVAR;
      calls.push({ endpoint, clock, floor: options.minContextSlot ?? 0 });
      const alternate = endpoint === pair[1];
      const slot = mode === "behind" && alternate && !clock ? 3999 :
        mode === "active" || (mode === "warming" && !alternate) ? 4001 : 4000;
      const value = keys.map(address => {
        const row = fixture.tables.find(t => t.address === address);
        const bytes = clock ? Buffer.alloc(40) : Buffer.from(row!.dataB64, "base64");
        if (clock) {
          bytes.writeBigUInt64LE(BigInt(slot));
          bytes.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
        } else if (alternate && mode === "changed") bytes[56] = bytes[56]! ^ 1;
        else if (mode === "warming" || mode === "active") bytes.writeBigUInt64LE(4000n, 12);
        return { owner: clock ? "Sysvar1111111111111111111111111111111111111" : row!.owner,
          data: [bytes.toString("base64"), "base64"], executable: false, lamports: 4000000, rentEpoch: 0 };
      });
      return { jsonrpc: "2.0", id, result: { context: { slot }, value } };
    }
    return Response.json(Array.isArray(body) ? body.map(reply) : reply(body));
  } });
  const original = pending();
  await rpc.getAccounts(fixture.tables.map(t => t.address), { commitment: "confirmed" });
  calls.length = 0;
  await resolveSource(rpc, input, original);
  for (const endpoint of pair) {
    assert.ok(calls.some(c => c.endpoint === endpoint && c.clock));
    assert.ok(calls.some(c => c.endpoint === endpoint && !c.clock && c.floor >= 4000));
  }
  // Identical bytes at primary 4001 and secondary 4000 cannot prove activation
  // on both providers. The same table becomes usable once both advance.
  mode = "warming";
  await assert.rejects(resolveSource(rpc, input, original), /just added/);
  mode = "active";
  await resolveSource(rpc, input, original);
  mode = "changed";
  await assert.rejects(resolveSource(rpc, input, original), /endpoint reads differ/i);
  mode = "behind";
  await assert.rejects(resolveSource(rpc, input, original), /verify the lookup table/i);
});
