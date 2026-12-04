/**
 * The vault message of a plan as `vault_transaction_create` carries it (compact encoding), compiled by the
 * agent from its own chosen plan. Its SHA-256 is the `payloadHash` of the agent's `SignIntent`.
 *
 * Key order follows Solana v0 message compilation with the vault as payer: the vault first, then keys in
 * the order the instructions name them, grouped as writable signers, read-only signers, writable and then
 * read-only non-signers. Lookup tables are applied in the plan's order, writable keys before read-only
 * ones, and, as the Squads program allows for a message it runs by CPI, program ids may load from a table.
 */
import type { Address, InnerPlan } from "@opensquadron/contracts";
import { encodeVaultMessage, sha256Hex } from "@opensquadron/txcheck";
import type { VaultMessage } from "@opensquadron/txcheck";

/** Lookup table contents by table address, as a two-endpoint read returned them. */
export type LookupTables = Readonly<Record<Address, readonly Address[]>>;

function base64Bytes(b64: string): Uint8Array {
  const text = atob(b64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/**
 * Compiles `plan` for `vault`. With `useTables`, the plan's lookup tables compact the message; each must be
 * present in `tables`.
 */
export function compileVaultMessage(plan: InnerPlan, vault: Address, tables: LookupTables = {}, useTables = false): VaultMessage {
  const meta = new Map<Address, { signer: boolean; writable: boolean }>();
  const entry = (key: Address) => {
    let m = meta.get(key);
    if (m === undefined) {
      m = { signer: false, writable: false };
      meta.set(key, m);
    }
    return m;
  };
  const payer = entry(vault);
  payer.signer = true;
  payer.writable = true;
  for (const ix of plan.instructions) {
    entry(ix.programId);
    for (const k of ix.keys) {
      const m = entry(k.pubkey);
      m.signer ||= k.isSigner;
      m.writable ||= k.isWritable;
    }
  }
  const lookups: VaultMessage["addressTableLookups"] = [];
  const loadedWritable: Address[] = [];
  const loadedReadonly: Address[] = [];
  if (useTables) {
    for (const table of plan.lookupTables) {
      const entries = Object.hasOwn(tables, table) ? tables[table] : undefined;
      if (entries === undefined) throw new Error(`Lookup table ${table} was not read`);
      const drain = (writable: boolean): [number[], Address[]] => {
        const indexes: number[] = [];
        const keys: Address[] = [];
        for (const [key, m] of [...meta.entries()]) {
          if (m.signer || m.writable !== writable) continue;
          const at = entries.indexOf(key);
          if (at < 0) continue;
          if (at > 255) throw new Error(`Lookup table ${table} index ${at} does not fit the compact encoding`);
          indexes.push(at);
          keys.push(key);
          meta.delete(key);
        }
        return [indexes, keys];
      };
      const [writableIndexes, w] = drain(true);
      const [readonlyIndexes, r] = drain(false);
      if (writableIndexes.length === 0 && readonlyIndexes.length === 0) continue;
      lookups.push({ accountKey: table, writableIndexes, readonlyIndexes });
      loadedWritable.push(...w);
      loadedReadonly.push(...r);
    }
  }
  const all = [...meta.entries()];
  const pick = (signer: boolean, writable: boolean) => all.filter(([, m]) => m.signer === signer && m.writable === writable).map(([k]) => k);
  const writableSigners = pick(true, true);
  const readonlySigners = pick(true, false);
  const writableNonSigners = pick(false, true);
  const readonlyNonSigners = pick(false, false);
  const accountKeys = [...writableSigners, ...readonlySigners, ...writableNonSigners, ...readonlyNonSigners];
  const resolvedKeys = [...accountKeys, ...loadedWritable, ...loadedReadonly];
  const indexOf = (key: Address) => {
    const at = resolvedKeys.indexOf(key);
    if (at < 0) throw new Error(`Key ${key} is missing from the compiled message`);
    return at;
  };
  return {
    numSigners: writableSigners.length + readonlySigners.length,
    numWritableSigners: writableSigners.length,
    numWritableNonSigners: writableNonSigners.length,
    accountKeys,
    instructions: plan.instructions.map((ix) => ({
      programIdIndex: indexOf(ix.programId),
      accountIndexes: ix.keys.map((k) => indexOf(k.pubkey)),
      data: base64Bytes(ix.dataB64),
    })),
    addressTableLookups: lookups,
  };
}

/** The compact vault message bytes of `plan` for `vault`. */
export function vaultMessageBytes(plan: InnerPlan, vault: Address, tables: LookupTables = {}, useTables = false): Uint8Array {
  return encodeVaultMessage(compileVaultMessage(plan, vault, tables, useTables));
}

/**
 * The encodings a proposal of `plan` can carry: without tables, and, when the plan names tables, with them
 * (the Squads builders use tables only when the message does not fit without them, and always for a buffer).
 */
export function vaultMessageCandidates(plan: InnerPlan, vault: Address, tables: LookupTables): { bytes: Uint8Array; hash: string; tables: boolean }[] {
  const plain = vaultMessageBytes(plan, vault);
  const out = [{ bytes: plain, hash: sha256Hex(plain), tables: false }];
  if (plan.lookupTables.length > 0) {
    const compact = vaultMessageBytes(plan, vault, tables, true);
    out.push({ bytes: compact, hash: sha256Hex(compact), tables: true });
  }
  return out;
}
