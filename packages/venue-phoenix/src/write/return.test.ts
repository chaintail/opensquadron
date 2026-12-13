import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { associatedTokenAddress } from '@opensquadron/solana';
import type { AccountInfo, SimulationResult } from '@opensquadron/contracts';
import { PHOENIX_USDC_MINT } from '../pins.ts';
import { ACCOUNT_DISCRIMINANTS, PHOENIX_CANONICAL_MINT, TRADER_CAPABILITY } from './wire.ts';
import { buildExit, buildPhoenixReturn, checkPhoenixReturnSimulation } from './builders.ts';
import { decodePhoenixInstructions } from './decode.ts';
import { env, makeChainCtx, makeGlobalConfigAccount, makeSplTokenAccount, makeTraderAccount,
  makeWithdrawQueueAccount, OTHER_DELEGATE, recordingMeta, VAULT } from './testing.ts';

const slot = recordingMeta.rpcSlot;
const amount = 4_998_495n;
const flat = makeTraderAccount({ collateralQuoteLots: amount });
const queue = makeWithdrawQueueAccount();
const destination = associatedTokenAddress(VAULT, PHOENIX_USDC_MINT);
const intermediate = associatedTokenAddress(VAULT, PHOENIX_CANONICAL_MINT);
const phoenix = makeSplTokenAccount(intermediate, PHOENIX_CANONICAL_MINT, VAULT, 0n);
const usdc = makeSplTokenAccount(destination, PHOENIX_USDC_MINT, VAULT, amount + 50_000_000n);
function change(acc: AccountInfo, edit: (data: Buffer) => void) {
  const data = Buffer.from(acc.dataB64, 'base64');
  edit(data);
  return { ...acc, dataB64: data.toString('base64') };
}
const read = (...accounts: AccountInfo[]) => makeChainCtx({
  trader: flat, extraAccounts: Object.fromEntries(accounts.map(a => [a.address, a])),
});

test('return uses the same atomic instructions as the VEN-07 exit and the pinned queue layout', async () => {
  assert.deepEqual(Buffer.from(ACCOUNT_DISCRIMINANTS.WITHDRAW_QUEUE_HEADER),
    createHash('sha256').update('account:withdraw_queue').digest().subarray(0, 8));
  for (const missing of [false, true]) {
    const c = makeChainCtx({ trader: flat, vaultPhx: missing ? null : 0n });
    const draft = await buildPhoenixReturn(c, env);
    assert.deepEqual(draft.plan, await buildExit(c, VAULT, env));
    assert.equal(draft.amount, '4998495');
    assert.equal(draft.withdrawalFee, '500000');
    assert.equal(draft.enqueuingFee, '500000');
    assert.equal(draft.vaultUsdc, '50000000');
    assert.equal(draft.createsPhoenixAta, missing);
    assert.equal(draft.usdcAta, destination);
    assert.equal(draft.phoenixAta, intermediate);
    const result = decodePhoenixInstructions(draft.plan.instructions);
    assert.deepEqual(result.flags, []);
    assert.deepEqual(result.actions.map(a => a.kind), missing ? ['token.account.create', 'perp.collateral'] : ['perp.collateral']);
  }
});

test('hot state, splines, orders, unknown entries and locked margin may accompany a zero displayed position count', async () => {
  for (const [offset, value] of [[96, 63], [96, 126], [152, 1], [200, 1], [223, 128], [224, 1]] as const) {
    await assert.rejects(buildPhoenixReturn(read(change(flat, b => { b[offset] = value; })), env), /order|position|unsupported/);
  }
  const locked = change(flat, b => {
    b[224] = 1;
    b.writeBigUInt64LE(0xffff0001n, 240);
    b.writeBigUInt64LE(1n, 248);
  });
  await assert.rejects(buildPhoenixReturn(read(locked), env), /locked/);
  await assert.rejects(buildPhoenixReturn(makeChainCtx(), env), /positions/);
});

test('debt, permission loss, a new cooldown or a different authority cannot become a proposal', async () => {
  for (const balance of [-1n, 0n]) {
    await assert.rejects(buildPhoenixReturn(read(makeTraderAccount({ collateralQuoteLots: balance })), env), /positive/);
  }
  await assert.rejects(buildPhoenixReturn(read(makeTraderAccount({ collateralQuoteLots: amount, flags: 62 ^ TRADER_CAPABILITY.CAN_WITHDRAW })), env), /capabilit/);
  await assert.rejects(buildPhoenixReturn(read(makeTraderAccount({ collateralQuoteLots: amount, authority: OTHER_DELEGATE })), env), /belong/);
  const gc = change(makeGlobalConfigAccount(), b => b.writeBigUInt64LE(10n, 512));
  const deposited = (ago: number) => change(flat, b => b.writeBigUInt64LE(BigInt(slot - ago), 192));
  await assert.rejects(buildPhoenixReturn(read(gc, deposited(9)), env), /cooldown/);
  assert.equal((await buildPhoenixReturn(read(gc, deposited(10)), env)).amount, String(amount));
});

test('an existing queue or an ambiguous budget cannot be treated as immediate', async () => {
  for (const [offset, value] of [[56, 1n], [32, amount - 1n], [48, BigInt(slot) + 1n], [0, 0n]] as const) {
    await assert.rejects(buildPhoenixReturn(read(change(queue, b => b.writeBigUInt64LE(value, offset))), env), /queue/i);
  }
  await assert.rejects(buildPhoenixReturn(read({ ...queue, owner: OTHER_DELEGATE }), env), /owner/);
  await assert.rejects(buildPhoenixReturn(makeChainCtx({ trader: flat, extraAccounts: { [queue.address]: null } }), env), /queue/);
});

test('tampered, delegated, frozen or already funded intermediate accounts refuse the proposed return', async () => {
  await assert.rejects(buildPhoenixReturn(makeChainCtx({ trader: flat, vaultPhx: 1n }), env), /already holds/);
  for (const token of [usdc, phoenix]) {
    for (const offset of [0, 32, 72, 108, 121, 129]) {
      await assert.rejects(buildPhoenixReturn(read(change(token, b => { b[offset] = b[offset]! ^ 1; })), env), /token account|approval/);
    }
  }
});

test('receipts bind endpoints, presence, hashes and a single current slot', async () => {
  await assert.rejects(buildPhoenixReturn(read(), env, slot + 1), /behind/);
  await assert.rejects(buildPhoenixReturn(makeChainCtx({ trader: flat, verifiedMatch: false }), env), /disagreed/);
  await assert.rejects(buildPhoenixReturn(read({ ...queue, slot: slot - 1 }), env), /receipt/);
  const ctx = read();
  const rpc = { ...ctx.rpc, async readVerified(keys: string[]) {
    const r = await ctx.rpc.readVerified(keys);
    return { ...r, accounts: r.accounts.map(a => a?.address === queue.address ? null : a) };
  } };
  await assert.rejects(buildPhoenixReturn({ ...ctx, rpc }, env), /receipt/);
});

test('the full simulated delta must reach the vault with zero residual approval, tokens or trader balance', async () => {
  const draft = await buildPhoenixReturn(read(), env);
  const empty = makeTraderAccount({ collateralQuoteLots: 0n });
  const sim: SimulationResult = { slot, err: null, logs: [], accounts: [empty, usdc, phoenix] };
  assert.equal(checkPhoenixReturnSimulation(draft, sim), '0');
  const create = await buildPhoenixReturn(makeChainCtx({ trader: flat, vaultPhx: null }), env);
  assert.equal(checkPhoenixReturnSimulation(create, sim), phoenix.lamports);
  for (const patch of [
    { slot: slot - 1 }, { err: 'failed' }, { accounts: [empty, usdc] }, { accounts: [flat, usdc, phoenix] },
    { accounts: [empty, { ...usdc, address: OTHER_DELEGATE }, phoenix] },
    { accounts: [empty, change(usdc, b => b.writeBigUInt64LE(50_000_000n, 64)), phoenix] },
    { accounts: [empty, usdc, change(phoenix, b => b.writeUInt32LE(1, 72))] },
    { accounts: [empty, usdc, change(phoenix, b => b.writeBigUInt64LE(1n, 64))] },
    { accounts: [empty, usdc, change(phoenix, b => b.writeBigUInt64LE(1n, 121))] },
  ]) assert.throws(() => checkPhoenixReturnSimulation(draft, { ...sim, ...patch }));
});
