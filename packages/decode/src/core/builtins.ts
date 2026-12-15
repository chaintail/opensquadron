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

const system: InstructionDecoder = (ix, context) => {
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
    case "Create Account": case "Create Account With Seed": {
      const created = key(ix, 1);
      const ownerProgram = String(field(call, "Owner program"));
      const targetsProtected = created === context.vault || context.squadronKeys?.has(created) === true;
      if (targetsProtected && ownerProgram !== SYSTEM_PROGRAM_ID) {
        return result(
          { kind: "system.takeover", op: "assign", account: created, to: ownerProgram },
          [riskFlag("VAULT_TAKEOVER", { account: created, op: call.name, to: ownerProgram })],
        );
      }
      return result({ kind: "account.create", detail: `Create account ${created}, ${amount(call)} SOL rent, owner ${ownerProgram}` });
    }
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
  const isToken2022 = ix.programId === TOKEN_2022_PROGRAM_ID.toBase58();
  const shape = (length: number, accounts: number): void => {
    if (bytes.length !== length || ix.keys.length < accounts) throw new Error("Invalid token instruction shape");
  };
  switch (tag) {
    case 3: {
      shape(9, 3);
      // On Token-2022, non-signer or writable extra keys carry transfer-hook CPI targets while the vault authority is signer.
      // Classic Token-2022 multisig transfers only append non-writable signers.
      if (isToken2022 && ix.keys.slice(3).some(k => !k.isSigner || k.isWritable)) return null;
      const raw = r.u64();
      const asset = context.tokenAccounts?.get(key(ix, 0));
      if (!asset || asset.mint === "SOL") return null;
      const target = context.tokenAccounts?.get(key(ix, 1));
      if (target && (target.mint !== asset.mint || target.decimals !== asset.decimals)) return null;
      return result({ kind: "transfer", asset, from: key(ix, 0), to: key(ix, 1), amount: rawAmount(raw, asset.decimals) });
    }
    case 12: {
      shape(10, 4);
      // On Token-2022, non-signer or writable extra keys carry transfer-hook CPI targets while the vault authority is signer.
      // Classic Token-2022 multisig transfers only append non-writable signers.
      if (isToken2022 && ix.keys.slice(4).some(k => !k.isSigner || k.isWritable)) return null;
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
      const decimals = checked ? r.u8() : undefined;
      if (checked) checkedAsset(key(ix, 1), decimals!, context);
      const account = key(ix, 0), to = key(ix, checked ? 2 : 1);
      const ownerIndex = checked ? 3 : 2;
      if (
        ix.programId === TOKEN_PROGRAM_ID.toBase58() &&
        raw > 0n &&
        to === PHOENIX_EMBER_STATE &&
        ix.keys.length === (checked ? 4 : 3) &&
        phoenixKeyMatches(ix, 0, false, true) &&
        (!checked || (decimals === 6 && phoenixKeyMatches(ix, 1, false, false, PHOENIX_CANONICAL_MINT))) &&
        phoenixKeyMatches(ix, checked ? 2 : 1, false, false, PHOENIX_EMBER_STATE) &&
        // Compiled Squads messages promote vault signer to writable and are validated at sequence level (e.g. marginChecks);
        // keep single-instruction Ember Approve matching strict readonly signer only for non-compiled vectors.
        (ix.keys[ownerIndex]?.isSigner === true && ix.keys[ownerIndex]?.isWritable === false) &&
        account === phoenixAta(key(ix, ownerIndex), PHOENIX_CANONICAL_MINT)
      ) {
        return result({
          kind: "perp.collateral",
          venue: "phoenix",
          direction: "withdraw",
          asset: { ...PHOENIX_USDC_ASSET },
          amount: rawAmount(raw, 6),
          account: phoenixTraderAddress(key(ix, ownerIndex)),
        });
      }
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

const PHOENIX_ETERNAL_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const PHOENIX_EMBER_PROGRAM_ID = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
const PHOENIX_EMBER_STATE = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz";
const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const PHOENIX_GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
const PHOENIX_PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
const PHOENIX_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PHOENIX_CANONICAL_MINT = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A";
const PHOENIX_GLOBAL_VAULT = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu";
const PHOENIX_EMBER_VAULT = "FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq";
const PHOENIX_WITHDRAW_QUEUE = "3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K";
const PHOENIX_GTI_HEADER = "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK";
const PHOENIX_ATB_HEADER = "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok";
const PHOENIX_USDC_ASSET: AssetRef = { mint: PHOENIX_USDC_MINT, symbol: "USDC", decimals: 6 };
const PHOENIX_ETERNAL_KEY = new PublicKey(PHOENIX_ETERNAL_PROGRAM_ID);
const UTF8_ENC = new TextEncoder();

const PHOENIX_DISC = {
  eternalDeposit: Uint8Array.of(202, 39, 52, 211, 53, 20, 250, 88),
  eternalWithdraw: Uint8Array.of(241, 36, 29, 111, 208, 31, 104, 217),
  eternalMarketOrder: Uint8Array.of(90, 118, 192, 252, 192, 99, 39, 145),
  emberDeposit: Uint8Array.of(242, 35, 198, 137, 82, 225, 242, 182),
  emberWithdraw: Uint8Array.of(183, 18, 70, 156, 148, 109, 161, 34),
} as const;

type PhoenixMarketPin = {
  readonly symbol: "SOL" | "BTC" | "ETH";
  readonly market: string;
  readonly tickSize: bigint;
  readonly baseLotDecimals: number;
  readonly spline: string;
};

function phoenixSpline(market: string): string {
  return PublicKey.findProgramAddressSync(
    [UTF8_ENC.encode("spline"), new PublicKey(market).toBytes()],
    PHOENIX_ETERNAL_KEY,
  )[0].toBase58();
}

const PHOENIX_MARKETS: Readonly<Record<string, PhoenixMarketPin>> = Object.freeze({
  "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2": Object.freeze({
    symbol: "SOL",
    market: "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2",
    tickSize: 100n,
    baseLotDecimals: 2,
    spline: phoenixSpline("71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2"),
  }),
  "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7": Object.freeze({
    symbol: "BTC",
    market: "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7",
    tickSize: 100n,
    baseLotDecimals: 4,
    spline: phoenixSpline("AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7"),
  }),
  "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88": Object.freeze({
    symbol: "ETH",
    market: "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88",
    tickSize: 100n,
    baseLotDecimals: 3,
    spline: phoenixSpline("9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88"),
  }),
});

const phoenixArenaCache = new Map<string, string>();

function phoenixArenaAddress(kind: "gti" | "atb", index: number): string {
  const cacheKey = `${kind}:${index}`;
  const cached = phoenixArenaCache.get(cacheKey);
  if (cached) return cached;
  const seed = kind === "gti" ? "global_trader_index" : "active_trader_buffer";
  const derived = PublicKey.findProgramAddressSync(
    [UTF8_ENC.encode(seed), Uint8Array.of(index)],
    PHOENIX_ETERNAL_KEY,
  )[0].toBase58();
  phoenixArenaCache.set(cacheKey, derived);
  return derived;
}

function phoenixTraderAddress(authority: string): string {
  return PublicKey.findProgramAddressSync(
    [UTF8_ENC.encode("trader"), new PublicKey(authority).toBytes(), Uint8Array.of(0), Uint8Array.of(0)],
    PHOENIX_ETERNAL_KEY,
  )[0].toBase58();
}

function phoenixAta(owner: string, mint: string): string {
  return getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, TOKEN_PROGRAM_ID).toBase58();
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function phoenixKeyMatches(ix: Ix, index: number, signer: boolean, writable: boolean, expected?: string): boolean {
  const meta = ix.keys[index];
  if (!meta || meta.isSigner !== signer) return false;
  // Compiled Squads VaultTransactions promote the vault payer (signer) to writable across every instruction.
  const writableOk = signer ? (!writable || meta.isWritable) : meta.isWritable === writable;
  return writableOk && (expected === undefined || meta.pubkey === expected);
}

function phoenixValidArenas(ix: Ix, start: number, end: number): boolean {
  if (end - start < 2 || !phoenixKeyMatches(ix, start, false, true, PHOENIX_GTI_HEADER)) return false;
  let atbStart = -1;
  for (let i = start + 1; i < end; i++) {
    if (ix.keys[i]?.pubkey === PHOENIX_ATB_HEADER) {
      atbStart = i;
      break;
    }
  }
  if (atbStart < start + 1) return false;
  const seen = new Set<string>();
  for (let i = start; i < end; i++) {
    const meta = ix.keys[i];
    if (!meta || meta.isSigner || !meta.isWritable || seen.has(meta.pubkey)) return false;
    seen.add(meta.pubkey);
  }
  for (let i = start + 1; i < atbStart; i++) {
    const idx = i - start;
    if (idx < 1 || idx > 255 || ix.keys[i]!.pubkey !== phoenixArenaAddress("gti", idx)) return false;
  }
  for (let i = atbStart + 1; i < end; i++) {
    const idx = i - atbStart;
    if (idx < 1 || idx > 255 || ix.keys[i]!.pubkey !== phoenixArenaAddress("atb", idx)) return false;
  }
  return true;
}

const phoenixEmber: InstructionDecoder = ix => {
  const data = decodeBase64(ix.dataB64);
  if (data.length < 9 || ix.keys.length !== 8) return null;
  const disc = data.subarray(0, 8);
  const isDeposit = bytesEqual(disc, PHOENIX_DISC.emberDeposit);
  const isWithdraw = !isDeposit && bytesEqual(disc, PHOENIX_DISC.emberWithdraw);
  if (!isDeposit && !isWithdraw) return null;
  const r = new ByteReader(data);
  r.bytes(8);
  let amount: bigint;
  if (isDeposit) {
    if (data.length !== 16) return null;
    amount = r.u64();
  } else {
    // EmberWithdraw carries Option<u64>: only explicit Some(amount > 0) has a verifiable amount.
    if (data.length !== 17 || r.u8() !== 1) return null;
    amount = r.u64();
  }
  if (amount <= 0n || r.remaining !== 0) return null;
  const owner = key(ix, 0);
  if (
    !phoenixKeyMatches(ix, 0, true, false) ||
    !phoenixKeyMatches(ix, 1, false, false, PHOENIX_EMBER_STATE) ||
    !phoenixKeyMatches(ix, 2, false, false, PHOENIX_USDC_MINT) ||
    !phoenixKeyMatches(ix, 3, false, true, PHOENIX_CANONICAL_MINT) ||
    !phoenixKeyMatches(ix, 4, false, true, phoenixAta(owner, PHOENIX_USDC_MINT)) ||
    !phoenixKeyMatches(ix, 5, false, true, phoenixAta(owner, PHOENIX_CANONICAL_MINT)) ||
    !phoenixKeyMatches(ix, 6, false, true, PHOENIX_EMBER_VAULT) ||
    !phoenixKeyMatches(ix, 7, false, false, TOKEN_PROGRAM_ID.toBase58())
  ) return null;
  return result({
    kind: "perp.collateral",
    venue: "phoenix",
    direction: isDeposit ? "deposit" : "withdraw",
    asset: { ...PHOENIX_USDC_ASSET },
    amount: rawAmount(amount, 6),
    account: phoenixTraderAddress(owner),
  });
};

const phoenixEternal: InstructionDecoder = ix => {
  const data = decodeBase64(ix.dataB64);
  if (data.length < 9) return null;
  const disc = data.subarray(0, 8);
  if (bytesEqual(disc, PHOENIX_DISC.eternalDeposit) || bytesEqual(disc, PHOENIX_DISC.eternalWithdraw)) {
    const isDeposit = bytesEqual(disc, PHOENIX_DISC.eternalDeposit);
    if (data.length !== 16) return null;
    const r = new ByteReader(data);
    r.bytes(8);
    const amount = r.u64();
    if (amount <= 0n || r.remaining !== 0) return null;
    if (
      !phoenixKeyMatches(ix, 0, false, false, PHOENIX_ETERNAL_PROGRAM_ID) ||
      !phoenixKeyMatches(ix, 1, false, false, PHOENIX_LOG_AUTHORITY) ||
      !phoenixKeyMatches(ix, 2, false, true, PHOENIX_GLOBAL_CONFIG) ||
      !phoenixKeyMatches(ix, 3, true, false)
    ) return null;
    const trader = key(ix, 3);
    const phxAta = phoenixAta(trader, PHOENIX_CANONICAL_MINT);
    if (isDeposit) {
      if (
        ix.keys.length < 10 ||
        !phoenixKeyMatches(ix, 4, false, true, phxAta) ||
        !phoenixKeyMatches(ix, 5, false, true) ||
        !phoenixKeyMatches(ix, 6, false, true, PHOENIX_GLOBAL_VAULT) ||
        !phoenixKeyMatches(ix, 7, false, false, TOKEN_PROGRAM_ID.toBase58()) ||
        !phoenixValidArenas(ix, 8, ix.keys.length)
      ) return null;
      return result({
        kind: "perp.collateral",
        venue: "phoenix",
        direction: "deposit",
        asset: { ...PHOENIX_USDC_ASSET },
        amount: rawAmount(amount, 6),
        account: key(ix, 5),
      });
    }
    if (
      ix.keys.length < 12 ||
      !phoenixKeyMatches(ix, 4, false, true) ||
      !phoenixKeyMatches(ix, 5, false, true, PHOENIX_PERP_ASSET_MAP) ||
      !phoenixKeyMatches(ix, 6, false, true, PHOENIX_GLOBAL_VAULT) ||
      !phoenixKeyMatches(ix, 7, false, true, phxAta) ||
      !phoenixKeyMatches(ix, 8, false, false, TOKEN_PROGRAM_ID.toBase58()) ||
      !phoenixValidArenas(ix, 9, ix.keys.length - 1) ||
      !phoenixKeyMatches(ix, ix.keys.length - 1, false, true, PHOENIX_WITHDRAW_QUEUE)
    ) return null;
    return result({
      kind: "perp.collateral",
      venue: "phoenix",
      direction: "withdraw",
      asset: { ...PHOENIX_USDC_ASSET },
      amount: rawAmount(amount, 6),
      account: key(ix, 4),
    });
  }
  if (!bytesEqual(disc, PHOENIX_DISC.eternalMarketOrder) || ix.keys.length < 10) return null;
  const r = new ByteReader(data);
  r.bytes(8);
  if (r.u8() !== 2) return null; // OrderPacket::ImmediateOrCancel
  const side = r.u8();
  if (side !== 0 && side !== 1) return null;
  const price = r.option(() => r.u64());
  if (price === null || price === 0n) return null;
  const numBaseLots = r.u64();
  if (numBaseLots === 0n) return null;
  if (r.option(() => r.u64()) !== null) return null;
  r.u64(); // minBaseLotsToFill
  r.u64(); // minQuoteLotsToFill
  if (r.u8() > 2) return null; // selfTradeBehavior
  r.option(() => r.u64()); // matchLimit
  r.bytes(16); // clientOrderId (u128)
  r.option(() => r.u64()); // lastValidSlot
  const orderFlags = r.u8();
  const cancelExisting = r.u8();
  if (cancelExisting > 1 || r.remaining !== 0) return null;
  if (orderFlags !== 0 && orderFlags !== 128) return null;
  const pin = PHOENIX_MARKETS[key(ix, ix.keys.length - 2)];
  if (!pin) return null;
  if (
    !phoenixKeyMatches(ix, 0, false, false, PHOENIX_ETERNAL_PROGRAM_ID) ||
    !phoenixKeyMatches(ix, 1, false, false, PHOENIX_LOG_AUTHORITY) ||
    !phoenixKeyMatches(ix, 2, false, true, PHOENIX_GLOBAL_CONFIG) ||
    !phoenixKeyMatches(ix, 3, true, false) ||
    !phoenixKeyMatches(ix, 4, false, true) ||
    !phoenixKeyMatches(ix, 5, false, true, PHOENIX_PERP_ASSET_MAP) ||
    !phoenixValidArenas(ix, 6, ix.keys.length - 2) ||
    !phoenixKeyMatches(ix, ix.keys.length - 2, false, true, pin.market) ||
    !phoenixKeyMatches(ix, ix.keys.length - 1, false, true, pin.spline)
  ) return null;
  const reduceOnly = orderFlags === 128;
  // Reduce-only orders trade opposite to the position side: a Bid closes a short; an Ask closes a long.
  const positionSide = reduceOnly ? (side === 0 ? "short" : "long") : (side === 0 ? "long" : "short");
  return result({
    kind: reduceOnly ? "perp.close" : "perp.open",
    venue: "phoenix",
    market: pin.symbol,
    side: positionSide,
    sizeBase: rawAmount(numBaseLots, pin.baseLotDecimals),
    limitPrice: rawAmount(price * pin.tickSize, 6 - pin.baseLotDecimals),
    settle: "sync",
    account: key(ix, 4),
  });
};

export function createDecoderRegistry(): DecoderRegistry {
  const registry = new DecoderRegistry()
    .register(PERCOLATOR_PROGRAM_ID, decodePercolator)
    .register(PHOENIX_ETERNAL_PROGRAM_ID, phoenixEternal)
    .register(PHOENIX_EMBER_PROGRAM_ID, phoenixEmber)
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
