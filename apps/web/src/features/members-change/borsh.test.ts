import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { ConfigAction } from "@opensquadron/contracts";
import { encodeConfigActions } from "./borsh.ts";

const A = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** The SDK's own shape of a contract action, written independently of the encoder under test. */
function sdkAction(a: ConfigAction): squads.types.ConfigAction {
  switch (a.op) {
    case "addMember":
      return { __kind: "AddMember", newMember: { key: new PublicKey(a.newMember.key), permissions: { mask: Number(a.newMember.initiate) | (Number(a.newMember.vote) << 1) | (Number(a.newMember.execute) << 2) } } };
    case "removeMember":
      return { __kind: "RemoveMember", oldMember: new PublicKey(a.oldMember) };
    case "changeThreshold":
      return { __kind: "ChangeThreshold", newThreshold: a.newThreshold };
    case "setTimeLock":
      return { __kind: "SetTimeLock", newTimeLock: a.newTimeLock };
    case "setRentCollector":
      return { __kind: "SetRentCollector", newRentCollector: a.newRentCollector === null ? null : new PublicKey(a.newRentCollector) };
    case "removeSpendingLimit":
      return { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(a.spendingLimit) };
    case "addSpendingLimit":
      return {
        __kind: "AddSpendingLimit", createKey: new PublicKey(a.createKey), vaultIndex: a.vaultIndex, mint: a.mint === "SOL" ? PublicKey.default : new PublicKey(a.mint),
        amount: BigInt(a.amount) as never, period: { oneTime: squads.types.Period.OneTime, day: squads.types.Period.Day, week: squads.types.Period.Week, month: squads.types.Period.Month }[a.period],
        members: a.members.map((k) => new PublicKey(k)), destinations: a.destinations.map((k) => new PublicKey(k)),
      };
  }
}

/** The Borsh `Vec<ConfigAction>` the SDK puts in `config_transaction_create`: its data without the 8 byte discriminator and the memo option. */
function sdkPayload(actions: ConfigAction[]): Uint8Array {
  const ix = squads.instructions.configTransactionCreate({
    multisigPda: new PublicKey(A), transactionIndex: 1n, creator: new PublicKey(B), rentPayer: new PublicKey(B), actions: actions.map(sdkAction),
  });
  const data = Uint8Array.from(ix.data);
  return data.subarray(8, data.length - 1);
}

const ALL: ConfigAction[] = [
  { op: "addMember", newMember: { key: C, initiate: true, vote: false, execute: true } },
  { op: "removeMember", oldMember: B },
  { op: "changeThreshold", newThreshold: 2 },
  { op: "setTimeLock", newTimeLock: 86_400 },
  { op: "setRentCollector", newRentCollector: null },
  { op: "setRentCollector", newRentCollector: A },
  { op: "removeSpendingLimit", spendingLimit: C },
  { op: "addSpendingLimit", createKey: A, vaultIndex: 1, mint: "SOL", amount: "18446744073709551615", period: "week", members: [B, C], destinations: [] },
  { op: "addSpendingLimit", createKey: B, vaultIndex: 0, mint: USDC, amount: "5000000", period: "oneTime", members: [A], destinations: [C] },
];

test("each action encodes to the bytes the Squads SDK writes", () => {
  for (const a of ALL) assert.deepEqual(encodeConfigActions([a]), sdkPayload([a]), a.op);
});

test("a list encodes as a count and the actions in order", () => {
  assert.deepEqual(encodeConfigActions(ALL), sdkPayload(ALL));
  assert.deepEqual(encodeConfigActions([]), Uint8Array.of(0, 0, 0, 0));
});

test("a value that does not fit its field is refused, not wrapped", () => {
  assert.throws(() => encodeConfigActions([{ op: "changeThreshold", newThreshold: 70_000 }]), RangeError);
  assert.throws(() => encodeConfigActions([{ op: "setTimeLock", newTimeLock: 2 ** 32 }]), RangeError);
  assert.throws(() => encodeConfigActions([{ op: "removeMember", oldMember: "not a key" }]), RangeError);
});
