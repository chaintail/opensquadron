/** Contract adapters for the MIT describe port and SPL's byte layouts. */
import { PublicKey } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import type { AssetRef, DecodedAction, Ix, RiskFlag } from "@opensquadron/contracts";
import { DecoderRegistry, rawAmount, riskFlag } from "./registry.ts";
import type { DecodeContext, DecodeResult, InstructionDecoder } from "./registry.ts";
import { SYSTEM_PROGRAM_ID, decodeSystemInstruction } from "./describe/system.ts";
import { COMPUTE_BUDGET_PROGRAM_ID, MEMO_PROGRAM_IDS, BPF_UPGRADEABLE_LOADER_ID,
  decodeComputeBudgetInstruction, decodeMemoInstruction, decodeLoaderInstruction } from "./describe/misc.ts";
import { STAKE_PROGRAM_ID, decodeStakeInstruction } from "./describe/stake.ts";
import { VOTE_PROGRAM_ID, decodeVoteInstruction } from "./describe/vote.ts";
import type { DecodedCall, ProgramDecoder } from "./describe/types.ts";
import { ByteReader } from "./describe/reader.ts";
import { decodeBase64, encodeHex } from "./bytes.ts";
import { decodePercolator, PERCOLATOR_PROGRAM_ID } from "./percolator.ts";

function key(ix: Ix, index: number): string {
  const value = ix.keys[index]?.pubkey;
  if (!value) throw new Error(`Missing instruction account ${index}`);
  return value;
}
function field(call: DecodedCall, name: string): string | bigint {
  const value = call.fields.find(item => item.label === name)?.value.value;
  if (value === undefined) throw new Error(`Missing decoded field ${name}`);
  return value;
}
function amount(call: DecodedCall): string {
  const value = field(call, "Amount");
  if (typeof value !== "bigint") throw new Error("Invalid amount field");
  return rawAmount(value, 9);
}
const result = (action: DecodedAction, flags: RiskFlag[] = []): DecodeResult => ({ actions: [action], flags });

const system: InstructionDecoder = ix => {
  const call = decodeSystemInstruction(ix);
  if (!call) return null;
  const account = key(ix, 0);
  switch (call.name) {
    case "Transfer": case "Transfer With Seed":
      return result({ kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: account,
        to: key(ix, call.name === "Transfer" ? 1 : 2), amount: amount(call) });
    case "Assign": case "Assign With Seed": case "Allocate": case "Allocate With Seed": {
      if (call.name.endsWith("With Seed")) key(ix, 1);
      const assign = call.name.startsWith("Assign");
      const to = call.accountTakeover?.newOwner ?? (assign ? String(field(call, "New owner program")) : undefined);
      return result({ kind: "system.takeover", op: assign ? "assign" : "allocate", account, ...(to ? { to } : {}) },
        call.accountTakeover ? [riskFlag("VAULT_TAKEOVER", { account, op: call.name, ...(to ? { to } : {}) })] : []);
    }
    case "Create Account": case "Create Account With Seed":
      return result({ kind: "account.create", detail: `Create account ${key(ix, 1)}, ${amount(call)} SOL rent, owner ${field(call, "Owner program")}` });
    default:
      // Contracts have no nonce action. Keep its bytes visible and flag nonce use.
      if (call.name.includes("Nonce")) {
        const raw = unknown(ix);
        return { actions: raw.actions, flags: [...raw.flags, riskFlag("NONCE_USE", { account, op: call.name })] };
      }
      return null;
  }
};

function unknown(ix: Ix): DecodeResult {
  return {
    actions: [{ kind: "unknown", programId: ix.programId, accounts: ix.keys.map(k => ({ ...k })), dataHex: encodeHex(decodeBase64(ix.dataB64)) }],
    flags: [riskFlag("UNKNOWN_PROGRAM", { programId: ix.programId, reason: "unsupportedOrMalformedInstruction" })],
  };
}

/** Preserve the public client's authority warnings even when contracts lack an action kind. */
function authorityAdapter(decode: ProgramDecoder): InstructionDecoder {
  return ix => {
    const call = decode(ix);
    if (!call) return null;
    const raw = unknown(ix);
    return { actions: raw.actions, flags: [...raw.flags, ...(call.authorityChanges ?? []).map(change =>
      riskFlag("AUTHORITY_CHANGE", { account: change.account, role: change.role, to: change.newAuthority ?? "none" })),
      ...(call.notes ?? []).filter(note => note.severity === "danger").map(note =>
        riskFlag("AUTHORITY_CHANGE", { programId: ix.programId, detail: note.message }))] };
  };
}

const compute: InstructionDecoder = ix => {
  const call = decodeComputeBudgetInstruction(ix);
  if (!call) return null;
  const labels: Record<string, [string, string]> = {
    "Request Heap Frame": ["Heap frame", "Bytes"],
    "Set Compute Unit Limit": ["Compute unit limit", "Units"],
    "Set Compute Unit Price": ["Compute unit price", "Micro-lamports per unit"],
    "Set Loaded Accounts Data Size Limit": ["Loaded accounts data size limit", "Bytes"],
  };
  const pair = labels[call.name];
  if (!pair) return null;
  return result({ kind: "compute.budget", detail: `${pair[0]} ${field(call, pair[1])}` });
};
const memo: InstructionDecoder = ix => {
  const call = decodeMemoInstruction(ix);
  return call ? result({ kind: "memo", detail: String(field(call, "Memo")) }) : null;
};

function checkedAsset(mint: string, decimals: number, context: DecodeContext): AssetRef {
  const known = context.assets?.get(mint);
  if (known && (known.mint !== mint || known.decimals !== decimals)) throw new Error("Mint metadata disagrees with instruction");
  return known ?? { mint, decimals };
}

const token: InstructionDecoder = (ix, context) => {
  const bytes = decodeBase64(ix.dataB64);
  const r = new ByteReader(bytes);
  const tag = r.u8();
  const shape = (length: number, accounts: number): void => {
    if (bytes.length !== length || ix.keys.length < accounts) throw new Error("Invalid token instruction shape");
  };
  switch (tag) {
    case 3: {
      shape(9, 3);
      const raw = r.u64();
      const asset = context.tokenAccounts?.get(key(ix, 0));
      if (!asset || asset.mint === "SOL") return null;
      const target = context.tokenAccounts?.get(key(ix, 1));
      if (target && (target.mint !== asset.mint || target.decimals !== asset.decimals)) return null;
      return result({ kind: "transfer", asset, from: key(ix, 0), to: key(ix, 1), amount: rawAmount(raw, asset.decimals) });
    }
    case 12: {
      shape(10, 4);
      const raw = r.u64();
      const asset = checkedAsset(key(ix, 1), r.u8(), context);
      for (const index of [0, 2]) {
        const known = context.tokenAccounts?.get(key(ix, index));
        if (known && (known.mint !== asset.mint || known.decimals !== asset.decimals)) return null;
      }
      return result({ kind: "transfer", asset, from: key(ix, 0), to: key(ix, 2), amount: rawAmount(raw, asset.decimals) });
    }
    case 4: case 13: {
      const checked = tag === 13;
      shape(checked ? 10 : 9, checked ? 4 : 3);
      const raw = r.u64();
      if (checked) checkedAsset(key(ix, 1), r.u8(), context);
      const account = key(ix, 0), to = key(ix, checked ? 2 : 1);
      return result({ kind: "token.authority", op: "approve", account, to },
        [riskFlag("TOKEN_DELEGATE_OR_CLOSE", { account, delegate: to, amount: raw.toString() })]);
    }
    case 6: {
      const authorityType = r.u8();
      if (authorityType > 3) return null; // Base authority types only; Token-2022 extension authorities remain unknown.
      const to = r.option(() => r.pubkey())?.toBase58();
      shape(to ? 35 : 3, 2);
      const account = key(ix, 0);
      return result({ kind: "token.authority", op: "setAuthority", account, ...(to ? { to } : {}) },
        [riskFlag("AUTHORITY_CHANGE", { account, authorityType: String(authorityType), to: to ?? "none" })]);
    }
    case 9: {
      shape(1, 3);
      const account = key(ix, 0), to = key(ix, 1);
      return result({ kind: "token.authority", op: "closeAccount", account, to },
        [riskFlag("TOKEN_DELEGATE_OR_CLOSE", { account, destination: to })]);
    }
    case 1: case 16: case 18: {
      shape(tag === 1 ? 1 : 33, tag === 1 ? 4 : tag === 16 ? 3 : 2);
      if (tag !== 1) r.pubkey();
      return result({ kind: "token.account.create", detail: `Initialize token account ${key(ix, 0)} for mint ${key(ix, 1)}` });
    }
    default: return null; // Extensions are never silently described as a base token instruction.
  }
};

const associatedToken: InstructionDecoder = (ix, context) => {
  const data = decodeBase64(ix.dataB64);
  if (data.length > 1 || (data.length === 1 && data[0] !== 0 && data[0] !== 1)) return null;
  const owner = key(ix, 2), mint = key(ix, 3), program = key(ix, 5);
  if (key(ix, 4) !== SYSTEM_PROGRAM_ID || (program !== TOKEN_PROGRAM_ID.toBase58() && program !== TOKEN_2022_PROGRAM_ID.toBase58())) return null;
  const expected = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(program));
  if (key(ix, 1) !== expected.toBase58()) return null;
  const asset = context.assets?.get(mint);
  if (asset && asset.mint !== mint) return null;
  return result({ kind: "token.account.create", detail: `Associated token account for ${asset?.symbol ?? mint} owned by ${owner}` });
};

export function createDecoderRegistry(): DecoderRegistry {
  const registry = new DecoderRegistry()
    .register(PERCOLATOR_PROGRAM_ID, decodePercolator)
    .register(SYSTEM_PROGRAM_ID, system)
    .register(TOKEN_PROGRAM_ID.toBase58(), token)
    .register(TOKEN_2022_PROGRAM_ID.toBase58(), token)
    .register(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), associatedToken)
    .register(COMPUTE_BUDGET_PROGRAM_ID, compute)
    .register(BPF_UPGRADEABLE_LOADER_ID, authorityAdapter(decodeLoaderInstruction))
    .register(STAKE_PROGRAM_ID, authorityAdapter(decodeStakeInstruction))
    .register(VOTE_PROGRAM_ID, authorityAdapter(decodeVoteInstruction));
  for (const program of MEMO_PROGRAM_IDS) registry.register(program, memo);
  return registry;
}
