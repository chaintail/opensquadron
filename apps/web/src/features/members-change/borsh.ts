/**
 * The Borsh `Vec<ConfigAction>` of a list of config actions: the bytes `config_transaction_create`
 * carries and a config intent hashes (contracts: `SignIntent.payloadHash`). The screen encodes what
 * it showed, from the contract's `ConfigAction`, and never from the built transaction.
 *
 * Layout (Squads v4 `state/config_transaction.rs`): u32 count, then per action a u8 kind and its
 * fields; keys are 32 bytes, an option is a 0 or 1 byte then the value, a vec is a u32 count then
 * the items, integers are little endian.
 */
import type { Address, ConfigAction, SpendingLimitPeriod } from "@opensquadron/contracts";
import { decodeBase58 } from "../../app/address.ts";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const PERIODS: Record<SpendingLimitPeriod, number> = { oneTime: 0, day: 1, week: 2, month: 3 };

class Writer {
  readonly out: number[] = [];
  u8(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new RangeError(`${n} does not fit u8`);
    this.out.push(n);
  }
  uint(value: bigint, bytes: number): void {
    if (value < 0n || value >= 1n << BigInt(8 * bytes)) throw new RangeError(`${value} does not fit u${8 * bytes}`);
    for (let i = 0; i < bytes; i++) this.out.push(Number((value >> BigInt(8 * i)) & 0xffn));
  }
  key(address: Address): void {
    const bytes = decodeBase58(address);
    if (!bytes || bytes.length !== 32) throw new RangeError(`${address} is not a 32 byte key`);
    for (const b of bytes) this.out.push(b);
  }
  keys(list: readonly Address[]): void {
    this.uint(BigInt(list.length), 4);
    for (const k of list) this.key(k);
  }
}

function action(w: Writer, a: ConfigAction): void {
  switch (a.op) {
    case "addMember":
      w.u8(0);
      w.key(a.newMember.key);
      w.u8(Number(a.newMember.initiate) | (Number(a.newMember.vote) << 1) | (Number(a.newMember.execute) << 2));
      return;
    case "removeMember":
      w.u8(1);
      w.key(a.oldMember);
      return;
    case "changeThreshold":
      w.u8(2);
      w.uint(BigInt(a.newThreshold), 2);
      return;
    case "setTimeLock":
      w.u8(3);
      w.uint(BigInt(a.newTimeLock), 4);
      return;
    case "addSpendingLimit":
      w.u8(4);
      w.key(a.createKey);
      w.u8(a.vaultIndex);
      w.key(a.mint === "SOL" ? SYSTEM_PROGRAM : a.mint);
      w.uint(BigInt(a.amount), 8);
      w.u8(PERIODS[a.period]);
      w.keys(a.members);
      w.keys(a.destinations);
      return;
    case "removeSpendingLimit":
      w.u8(5);
      w.key(a.spendingLimit);
      return;
    case "setRentCollector":
      w.u8(6);
      if (a.newRentCollector === null) w.u8(0);
      else {
        w.u8(1);
        w.key(a.newRentCollector);
      }
      return;
  }
}

export function encodeConfigActions(actions: readonly ConfigAction[]): Uint8Array {
  const w = new Writer();
  w.uint(BigInt(actions.length), 4);
  for (const a of actions) action(w, a);
  return Uint8Array.from(w.out);
}
