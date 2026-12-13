import assert from "node:assert/strict";
import { test } from "node:test";
import { associatedTokenAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "@opensquadron/solana";
import { ValuedBalanceSchema } from "@opensquadron/contracts";
import { FIXTURE_USDC } from "../fixture/data.ts";
import { readAccountBalances } from "../api/windows.ts";
import { LIVE_MULTISIG, LIVE_VAULT, TOKEN_ACCOUNT, context, testSource } from "./testsupport/source.ts";

const query = { multisig: LIVE_MULTISIG, vaultIndex: 0 };
function setup(program = TOKEN_PROGRAM) {
  const source = testSource();
  const original = source.store.get(TOKEN_ACCOUNT)!;
  const mint = source.store.get(FIXTURE_USDC)!;
  original.owner = mint.owner = program;
  const address = associatedTokenAddress(LIVE_VAULT, FIXTURE_USDC, program);
  const associated = { ...original, address };
  source.store.set(address, associated);

  const list = source.rpc.getTokenBalances.bind(source.rpc);
  let discovery = 0;
  let keys = [TOKEN_ACCOUNT, address];
  source.rpc.getTokenBalances = async (...args) => {
    discovery++;
    const template = (await list(...args))[0]!;
    // The discovery projection reports 1 for both, even with the wrong program.
    return keys.map(account => ({ ...template, account }));
  };
  const load = () => readAccountBalances(source.provider, query, context().signal);
  return { source, original, associated, mint, address, load, count: () => discovery, set: (k: string[]) => { keys = k; } };
}
function token(row: { dataB64: string }, raw: bigint, state = 1, tag?: number) {
  const bytes = Buffer.from(row.dataB64, "base64").subarray(0, 165);
  bytes.writeBigUInt64LE(raw, 64);
  bytes[108] = state;
  row.dataB64 = (tag == null ? bytes : Buffer.concat([bytes, Buffer.from([tag])])).toString("base64");
}

test("split vault uses the paired amount, actual program and derived source in a single observation", async () => {
  const { load, source, original, associated, address, set, count } = setup();
  token(original, 8_000_000n);
  token(associated, 4_000_000n);
  const rows = await load();
  assert.equal(count(), 1);
  assert.deepEqual(source.verifiedCalls.filter(keys => keys.includes(TOKEN_ACCOUNT)), [[TOKEN_ACCOUNT, address]]);
  assert.equal(rows[0]?.tokenAccount, undefined);
  assert.deepEqual(rows.slice(1).map(b => [b.asset.mint, b.owner, b.asset.decimals, b.amount, b.tokenAccount]), [
    [FIXTURE_USDC, LIVE_VAULT, 6, "8000000", { address: TOKEN_ACCOUNT, associated: false, program: TOKEN_PROGRAM, state: "initialized", slot: 100 }],
    [FIXTURE_USDC, LIVE_VAULT, 6, "4000000", { address, associated: true, program: TOKEN_PROGRAM, state: "initialized", slot: 100 }],
  ]);
  const ordinary = await source.provider.read("useBalances", query, context());
  assert.deepEqual(ordinary, ValuedBalanceSchema.array().parse(rows.map(({ tokenAccount, ...balance }) => balance)));
  set([TOKEN_ACCOUNT]);
  assert.deepEqual((await load()).slice(1).map(b => b.tokenAccount?.associated), [false]);
  set([address]);
  assert.deepEqual((await load()).slice(1).map(b => b.tokenAccount?.associated), [true]);
  set([]);
  assert.deepEqual((await load()).map(b => b.asset.mint), ["SOL"]);
});

test("equal and frozen holdings never exchange evidence on order change or account closure", async () => {
  const { load, source, original, associated, address, set } = setup();
  token(original, 9007199254740993n, 2);
  token(associated, 9007199254740993n);
  set([address, TOKEN_ACCOUNT]);
  const rows = await load();
  assert.deepEqual(rows.slice(1).map(b => [b.amount, b.tokenAccount?.address, b.tokenAccount?.state]), [
    ["9007199254740993", address, "initialized"], ["9007199254740993", TOKEN_ACCOUNT, "frozen"],
  ]);
  source.store.delete(TOKEN_ACCOUNT);
  token(associated, 0n, 2);
  set([TOKEN_ACCOUNT, address]);
  assert.deepEqual((await load()).slice(1).map(b => [b.amount, b.tokenAccount?.address, b.tokenAccount?.state]),
    [["0", address, "frozen"]]);
});

test("the program is part of the associated address and layouts must match the transfer planner", async () => {
  const fixture = setup(TOKEN_2022_PROGRAM);
  const { load, original, associated, address, mint } = fixture;
  assert.notEqual(address, associatedTokenAddress(LIVE_VAULT, FIXTURE_USDC, TOKEN_PROGRAM));
  token(original, 12n, 1, 1);
  token(associated, 42n, 1, 2);
  const rows = await load();
  assert.equal(rows[1]?.tokenAccount?.state, "unsupported");
  assert.deepEqual(rows[2]?.tokenAccount, { address, associated: true, state: "initialized", slot: 100, program: TOKEN_2022_PROGRAM });
  mint.dataB64 = Buffer.concat([Buffer.from(mint.dataB64, "base64"), Buffer.alloc(84)]).toString("base64");
  assert.equal((await load())[2]?.tokenAccount?.state, "unsupported");
  const legacy = setup();
  token(legacy.associated, 11n, 1, 2);
  assert.equal((await legacy.load())[2]?.tokenAccount?.state, "unsupported");
});

test("an invalid or disputed read produces no source evidence even when the other row appears valid", async () => {
  for (const mutate of [
    (f: ReturnType<typeof setup>) => { f.mint.executable = true; },
    (f: ReturnType<typeof setup>) => { f.associated.executable = true; },
    (f: ReturnType<typeof setup>) => { f.set([f.address, f.address]); },
    (f: ReturnType<typeof setup>) => { f.associated.slot = 1; },
    (f: ReturnType<typeof setup>) => { f.original.address = f.address; },
    (f: ReturnType<typeof setup>) => { token(f.original, 8n, 0); },
    (f: ReturnType<typeof setup>) => { f.source.mismatch(); },
  ]) {
    const f = setup();
    mutate(f);
    let sent = 0;
    await assert.rejects(f.source.provider.read("useBalances", query, { ...context(), tokenAccounts: () => { sent++; } }));
    assert.equal(sent, 0);
  }
});
