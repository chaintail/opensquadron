import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { AssetRefSchema, DecodedActionSchema, IxSchema, RiskFlagSchema } from "@opensquadron/contracts";
import type { Ix } from "@opensquadron/contracts";
import { decodeInstruction, decodeStoredMessage, describe } from "@opensquadron/decode";
import type { DecodeContext } from "@opensquadron/decode";
import { decodePercolatorRefresh, parsePercolatorPortfolioOwner, PERCOLATOR_PORTFOLIO_DATA_SIZE, PERCOLATOR_PORTFOLIO_MAGIC, PERCOLATOR_PROGRAM_ID } from "./percolator.ts";
import system from "@opensquadron/vectors/out/decode-core/system.json" with { type: "json" };
import token from "@opensquadron/vectors/out/decode-core/token.json" with { type: "json" };
import token2022 from "@opensquadron/vectors/out/decode-core/token-2022.json" with { type: "json" };
import ata from "@opensquadron/vectors/out/decode-core/ata.json" with { type: "json" };
import memo from "@opensquadron/vectors/out/decode-core/memo.json" with { type: "json" };
import compute from "@opensquadron/vectors/out/decode-core/compute-budget.json" with { type: "json" };
import percolator from "@opensquadron/vectors/out/decode-percolator/ix.json" with { type: "json" };
import percolatorVen04 from "@opensquadron/vectors/out/decode-percolator/ven04.json" with { type: "json" };

const families = [system, token, token2022, ata, memo, compute];
const assets = (record: Record<string, unknown>) => new Map(Object.entries(record).map(([address, asset]) =>
  [address, AssetRefSchema.parse(asset)]));

for (const family of families) for (const vector of family.cases) {
  test(`F-05 ${family.family}/${vector.name}`, () => {
    const { instruction, context } = vector.input;
    const result = decodeInstruction(IxSchema.parse(instruction), {
      assets: assets(context.assets), tokenAccounts: assets(context.tokenAccounts),
    });
    assert.deepEqual(result.actions, vector.expected);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
  });
}

interface PercolatorVectorContext {
  vault?: string;
  portfolioOwners?: Record<string, string | undefined>;
  squadronKeys?: string[];
  requireVerifiedOwners?: boolean;
}

const toDecodeContext = (ctx?: PercolatorVectorContext): DecodeContext => {
  if (!ctx) return {};
  const owners = ctx.portfolioOwners
    ? new Map(Object.entries(ctx.portfolioOwners).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined;
  return {
    ...(ctx.vault !== undefined ? { vault: ctx.vault } : {}),
    ...(owners !== undefined ? { percolatorPortfolioOwners: owners } : {}),
    ...(ctx.squadronKeys !== undefined ? { squadronKeys: new Set(ctx.squadronKeys) } : {}),
    ...(ctx.requireVerifiedOwners !== undefined ? { requireVerifiedPortfolioOwners: ctx.requireVerifiedOwners } : {}),
  };
};

for (const vector of percolator.cases) {
  test(`F-12 ${vector.name}: exact action, flags and unchanged instruction envelope`, () => {
    const instruction = IxSchema.parse(vector.input);
    instruction.keys.forEach(Object.freeze);
    Object.freeze(instruction.keys);
    Object.freeze(instruction);
    const result = decodeInstruction(instruction, toDecodeContext(vector.context));
    assert.deepEqual(result.actions, [vector.expected]);
    assert.deepEqual(result.flags, vector.expectedFlags as unknown);
    assert.deepEqual(instruction, vector.input);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
    if (vector.expected.kind === "unknown") {
      assert.ok(result.flags.some(flag => flag.code === "UNKNOWN_PROGRAM"));
      if (vector.parameters.op === 10) {
        const flag = result.flags[0]!;
        assert.equal(flag.evidence.reason, "noContractAction");
        assert.equal(flag.evidence.op, "refreshLeg");
        assert.equal(flag.evidence.market, "BTC");
        assert.ok(decodePercolatorRefresh(instruction));
      }
    } else {
      assert.deepEqual(result.flags, []);
      assert.ok(describe(result.actions[0]!).title.length > 0);
    }
  });
}

for (const msg of percolatorVen04.storedMessages) {
  test(`VEN-04 compiled Squads message ${msg.name}: decodes directly via decodeStoredMessage`, () => {
    const bytes = new Uint8Array(Buffer.from(msg.compactHex, "hex"));
    const result = decodeStoredMessage(bytes, {
      encoding: msg.encoding === "compact" ? "compact" : "borsh",
      context: toDecodeContext(msg.context),
    });
    assert.deepEqual(result.actions, msg.expectedActions);
    assert.deepEqual(result.flags, msg.expectedFlags);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
  });
}

for (const vector of percolatorVen04.cases) {
  test(`VEN-04 compiled ix ${vector.name}: exact action, side and flags`, () => {
    const instruction = IxSchema.parse(vector.input);
    const result = decodeInstruction(instruction, toDecodeContext(vector.context));
    assert.deepEqual(result.actions, [vector.expected]);
    assert.deepEqual(result.flags, vector.expectedFlags);
    result.actions.forEach(action => DecodedActionSchema.parse(action));
    result.flags.forEach(flag => RiskFlagSchema.parse(flag));
    if (vector.expectedRefresh) {
      assert.deepEqual(decodePercolatorRefresh(instruction), vector.expectedRefresh);
    } else {
      assert.ok(describe(result.actions[0]!).title.length > 0);
    }
  });
}

test("the independent corpora retain all 95 core vectors, 33 CLI Percolator vectors, 15 ven04 vectors and seven ops", () => {
  assert.equal(families.reduce((sum, family) => sum + family.cases.length, 0), 95);
  assert.equal(percolator.cases.length, 33);
  assert.equal(percolatorVen04.cases.length, 15);
  assert.equal(percolatorVen04.storedMessages.length, 4);
  assert.deepEqual([...new Set(percolator.cases.map(c => c.parameters.op))].sort((a, b) => a - b), [5, 6, 7, 10, 11, 19, 23]);
});

const vectorRecord = (name: string) => percolator.cases.find(c => c.name === name)!;
const vectorNamed = (name: string): Ix => IxSchema.parse(vectorRecord(name).input);
const raw = (instruction: Ix, expectedReason = "unsupportedOrMalformedInstruction", context: DecodeContext = {}): void => {
  const result = decodeInstruction(instruction, context);
  assert.deepEqual(result.actions, [{ kind: "unknown", programId: instruction.programId,
    accounts: instruction.keys, dataHex: Buffer.from(instruction.dataB64, "base64").toString("hex") }]);
  assert.ok(result.flags.some(flag => flag.code === "UNKNOWN_PROGRAM"));
  assert.equal(result.flags[0]!.evidence.reason, expectedReason);
};

test("Percolator rejects truncated/trailing data, dropped required privileges and fixed-account privilege elevation", () => {
  const fixedIndices: Record<string, Set<number>> = {
    init_portfolio: new Set([0]),
    deposit_three_usdc: new Set([0, 4, 5, 6]),
    withdraw_three_usdc: new Set([0, 4, 5, 6]),
    bilateral_open: new Set([0, 1]),
    close_to_owner: new Set([]),
    close_to_other_recipient: new Set([]),
    matcher_open_short: new Set([0, 3, 4, 5, 6]),
    matcher_close_long: new Set([0, 3, 4, 5, 6]),
  };
  for (const name of Object.keys(fixedIndices)) {
    const rec = vectorRecord(name);
    const instruction = IxSchema.parse(rec.input);
    const ctx = toDecodeContext(rec.context);
    const bytes = Buffer.from(instruction.dataB64, "base64");
    for (let length = 0; length < bytes.length; length++) raw({ ...instruction, dataB64: bytes.subarray(0, length).toString("base64") }, "unsupportedOrMalformedInstruction", ctx);
    raw({ ...instruction, dataB64: Buffer.concat([bytes, Buffer.from([0])]).toString("base64") }, "unsupportedOrMalformedInstruction", ctx);
    for (let index = 0; index < instruction.keys.length; index++) {
      const k = instruction.keys[index]!;
      // Dropping any required privilege must always fail closed.
      if (k.isSigner) {
        const dropped = structuredClone(instruction);
        dropped.keys[index]!.isSigner = false;
        raw(dropped, "unsupportedOrMalformedInstruction", ctx);
      }
      if (k.isWritable) {
        const dropped = structuredClone(instruction);
        dropped.keys[index]!.isWritable = false;
        raw(dropped, "unsupportedOrMalformedInstruction", ctx);
      }
      // Fixed program/state/mint accounts never become signers; fixed readonly accounts never become writable.
      if (fixedIndices[name]!.has(index)) {
        const badSigner = structuredClone(instruction);
        badSigner.keys[index]!.isSigner = true;
        raw(badSigner, "unsupportedOrMalformedInstruction", ctx);
        if (!k.isWritable) {
          const badWritable = structuredClone(instruction);
          badWritable.keys[index]!.isWritable = true;
          raw(badWritable, "unsupportedOrMalformedInstruction", ctx);
        }
      }
      if (index < (name.startsWith("matcher_") ? 7 : instruction.keys.length)) {
        raw({ ...instruction, keys: instruction.keys.slice(0, index) }, "unsupportedOrMalformedInstruction", ctx);
      }
    }
  }
  // Extra accounts in op 23 may be promoted writable by sibling instructions, never signer.
  const matcher = vectorNamed("matcher_open_short");
  const promotedExtra = structuredClone(matcher);
  promotedExtra.keys[7]!.isWritable = true;
  assert.equal(decodeInstruction(promotedExtra).actions[0]!.kind, "perp.open");
  const signerExtra = structuredClone(matcher);
  signerExtra.keys[7]!.isSigner = true;
  raw(signerExtra);
});

test("bilateral op 11 enforces ruling (b): verified vault side only, no default side, refuses self-trade and squadron counterparty", () => {
  const base = vectorNamed("bilateral_open");
  const walletA = Keypair.generate().publicKey.toBase58();
  const walletB = Keypair.generate().publicKey.toBase58();
  const pdaVault = PublicKey.findProgramAddressSync([Buffer.from("vault-a")], new PublicKey(PERCOLATOR_PROGRAM_ID))[0].toBase58();
  const pdaEphemeral = PublicKey.findProgramAddressSync([Buffer.from("ephemeral-0")], new PublicKey(PERCOLATOR_PROGRAM_ID))[0].toBase58();
  const longPfl = base.keys[2]!.pubkey;
  const shortPfl = base.keys[4]!.pubkey;

  // Vault on long side with verified owners -> long, counterparty is short.
  const vaultLong = structuredClone(base);
  vaultLong.keys[3] = { pubkey: pdaVault, isSigner: true, isWritable: true };
  vaultLong.keys[5] = { pubkey: walletA, isSigner: true, isWritable: false };
  const longCtx: DecodeContext = {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, pdaVault], [shortPfl, walletA]]),
    squadronKeys: new Set([pdaVault, pdaEphemeral]),
    requireVerifiedPortfolioOwners: true,
  };
  const resLong = decodeInstruction(vaultLong, longCtx);
  assert.equal(resLong.flags.length, 0);
  assert.equal(resLong.actions[0]!.kind, "perp.open");
  if (resLong.actions[0]!.kind === "perp.open") {
    assert.equal(resLong.actions[0]!.side, "long");
    assert.equal(resLong.actions[0]!.account, longPfl);
    assert.deepEqual(resLong.actions[0]!.counterparty, { account: shortPfl, side: "short" });
  }

  // Vault on short side (even if counterparty is also writable or off-curve) -> short, counterparty is long.
  const vaultShort = structuredClone(base);
  vaultShort.keys[3] = { pubkey: walletA, isSigner: true, isWritable: true };
  vaultShort.keys[5] = { pubkey: pdaVault, isSigner: true, isWritable: false };
  const shortCtx: DecodeContext = {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, walletA], [shortPfl, pdaVault]]),
    squadronKeys: new Set([pdaVault, pdaEphemeral]),
    requireVerifiedPortfolioOwners: true,
  };
  const resShort = decodeInstruction(vaultShort, shortCtx);
  assert.equal(resShort.flags.length, 0);
  assert.equal(resShort.actions[0]!.kind, "perp.open");
  if (resShort.actions[0]!.kind === "perp.open") {
    assert.equal(resShort.actions[0]!.side, "short");
    assert.equal(resShort.actions[0]!.account, shortPfl);
    assert.deepEqual(resShort.actions[0]!.counterparty, { account: longPfl, side: "long" });
  }

  // No vault context (even with writable off-curve PDA!) -> fail closed with bilateralNoVault (no heuristic).
  raw(vaultLong, "bilateralNoVault", {});
  raw(vaultShort, "bilateralNoVault", {});

  // Vault owns both legs -> bilateralVaultOwnsBothLegs.
  const bothVault = structuredClone(base);
  bothVault.keys[3] = { pubkey: pdaVault, isSigner: true, isWritable: true };
  bothVault.keys[5] = { pubkey: pdaVault, isSigner: true, isWritable: true };
  raw(bothVault, "bilateralVaultOwnsBothLegs", {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, pdaVault], [shortPfl, pdaVault]]),
    requireVerifiedPortfolioOwners: true,
  });

  // Vault owns neither leg -> bilateralVaultOwnsNeitherLeg.
  const neitherVault = structuredClone(base);
  neitherVault.keys[3] = { pubkey: walletA, isSigner: true, isWritable: false };
  neitherVault.keys[5] = { pubkey: walletB, isSigner: true, isWritable: false };
  raw(neitherVault, "bilateralVaultOwnsNeitherLeg", {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, walletA], [shortPfl, walletB]]),
    requireVerifiedPortfolioOwners: true,
  });

  // Counterparty owner is a squadron key (e.g., ephemeral signer PDA) -> bilateralSquadronCounterparty.
  const ephemCp = structuredClone(base);
  ephemCp.keys[3] = { pubkey: pdaVault, isSigner: true, isWritable: true };
  ephemCp.keys[5] = { pubkey: pdaEphemeral, isSigner: true, isWritable: false };
  raw(ephemCp, "bilateralSquadronCounterparty", {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, pdaVault], [shortPfl, pdaEphemeral]]),
    squadronKeys: new Set([pdaVault, pdaEphemeral]),
    requireVerifiedPortfolioOwners: true,
  });

  // Missing verified owner when requireVerifiedPortfolioOwners=true -> bilateralOwnerUnverified.
  raw(vaultLong, "bilateralOwnerUnverified", {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, pdaVault]]),
    requireVerifiedPortfolioOwners: true,
  });

  // Mismatched verified owner (even when requireVerifiedPortfolioOwners=false) -> bilateralOwnerUnverified.
  raw(vaultLong, "bilateralOwnerUnverified", {
    vault: pdaVault,
    percolatorPortfolioOwners: new Map([[longPfl, pdaVault], [shortPfl, walletB]]),
    requireVerifiedPortfolioOwners: false,
  });

  // Aliased portfolios -> bilateralAliasedPortfolio.
  const aliasedPfl = structuredClone(vaultShort);
  aliasedPfl.keys[4]!.pubkey = aliasedPfl.keys[2]!.pubkey;
  raw(aliasedPfl, "bilateralAliasedPortfolio", shortCtx);
});

test("parsePercolatorPortfolioOwner validates program, executability, size, magic and DEX", () => {
  const dex = new PublicKey("6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn").toBytes();
  const owner = Keypair.generate().publicKey;
  const valid = new Uint8Array(PERCOLATOR_PORTFOLIO_DATA_SIZE);
  new DataView(valid.buffer).setUint32(0, PERCOLATOR_PORTFOLIO_MAGIC, true);
  valid.set(dex, 24);
  valid.set(owner.toBytes(), 56);
  assert.equal(parsePercolatorPortfolioOwner(PERCOLATOR_PROGRAM_ID, false, valid), owner.toBase58());
  assert.equal(parsePercolatorPortfolioOwner(PERCOLATOR_PROGRAM_ID, true, valid), null);
  assert.equal(parsePercolatorPortfolioOwner(owner.toBase58(), false, valid), null);
  assert.equal(parsePercolatorPortfolioOwner(PERCOLATOR_PROGRAM_ID, false, valid.subarray(0, 975)), null);
  const badMagic = valid.slice(); badMagic[0] = 0;
  assert.equal(parsePercolatorPortfolioOwner(PERCOLATOR_PROGRAM_ID, false, badMagic), null);
  const badDex = valid.slice(); badDex[24] = badDex[24]! ^ 1;
  assert.equal(parsePercolatorPortfolioOwner(PERCOLATOR_PROGRAM_ID, false, badDex), null);
});

test("RefreshLeg (op 10) decodes valid flags including compiled Squads forceHaircut and rejects malformed layouts", () => {
  const perm = vectorNamed("refresh_permissionless");
  const haircut = vectorNamed("refresh_force_haircut");
  const probe = vectorNamed("refresh_bankruptcy_probe");

  assert.deepEqual(decodePercolatorRefresh(perm), { mode: "refresh", market: "BTC", account: perm.keys[2]!.pubkey });
  assert.deepEqual(decodePercolatorRefresh(haircut), { mode: "forceHaircut", market: "BTC", account: haircut.keys[2]!.pubkey, owner: haircut.keys[3]!.pubkey });
  assert.deepEqual(decodePercolatorRefresh(probe), { mode: "probeBankrupt", market: "BTC", account: probe.keys[2]!.pubkey });

  // Promoted owner.isWritable=true in compiled Squads message still decodes forceHaircut cleanly.
  const compiledHaircut = structuredClone(haircut);
  compiledHaircut.keys[3]!.isWritable = true;
  assert.deepEqual(decodePercolatorRefresh(compiledHaircut), { mode: "forceHaircut", market: "BTC", account: haircut.keys[2]!.pubkey, owner: haircut.keys[3]!.pubkey });
  assert.equal(decodeInstruction(compiledHaircut).flags[0]!.evidence.op, "refreshLeg");

  // Malformed op 10 cases must fail closed with unsupportedOrMalformedInstruction (not noContractAction/refreshLeg).
  const badFlag = { ...perm, dataB64: Buffer.from([10, 3]).toString("base64") };
  const truncated = { ...perm, dataB64: Buffer.from([10]).toString("base64") };
  const trailing = { ...perm, dataB64: Buffer.from([10, 0, 0]).toString("base64") };
  const extraKeyOnPerm = { ...perm, keys: [...perm.keys, { pubkey: haircut.keys[3]!.pubkey, isSigner: true, isWritable: false }] };
  const missingOwnerOnHaircut = { ...haircut, keys: haircut.keys.slice(0, 3) };
  const unsignedHaircut = structuredClone(haircut);
  unsignedHaircut.keys[3]!.isSigner = false;
  const badMarket = structuredClone(perm);
  badMarket.keys[1]!.pubkey = perm.keys[2]!.pubkey;
  for (const bad of [badFlag, truncated, trailing, extraKeyOnPerm, missingOwnerOnHaircut, unsignedHaircut, badMarket]) {
    assert.equal(decodePercolatorRefresh(bad), null);
    raw(bad);
  }
});

test("matcher modes, side tags, zero bounds, market and deployment identities fail closed", () => {
  const instruction = vectorNamed("matcher_open_short");
  const bytes = Buffer.from(instruction.dataB64, "base64");
  for (const [offset, value] of [[1, 0], [1, 2], [2, 2], [2, 4], [2, 255], [3, 2], [3, 255]]) {
    const changed = Buffer.from(bytes); changed[offset!] = value!;
    raw({ ...instruction, dataB64: changed.toString("base64") });
  }
  for (const offset of [4, 12]) {
    const changed = Buffer.from(bytes); changed.fill(0, offset, offset + 8);
    raw({ ...instruction, dataB64: changed.toString("base64") });
  }
  for (const index of [0, 3, 4, 5, 6]) {
    const changed = structuredClone(instruction);
    changed.keys[index]!.pubkey = instruction.keys[2]!.pubkey;
    raw(changed);
  }
  raw({ ...instruction, programId: instruction.keys[2]!.pubkey }, "unregisteredProgram");
});

test("closure accepts rent to the vault with rentRecipient and refuses third-party rent recipient or unverified owner", () => {
  const closeToOther = vectorNamed("close_to_other_recipient");
  const before = structuredClone(closeToOther);
  assert.notEqual(closeToOther.keys[1]!.pubkey, closeToOther.keys[2]!.pubkey);
  assert.equal(closeToOther.keys[2]!.isWritable, true);
  raw(closeToOther, "closeRentRecipientNotVault", toDecodeContext(vectorRecord("close_to_other_recipient").context));
  raw(closeToOther, "closeRentRecipientNotVault", {});
  assert.deepEqual(closeToOther, before);

  const closeToOwner = vectorNamed("close_to_owner");
  const owner = closeToOwner.keys[1]!.pubkey;
  const portfolio = closeToOwner.keys[0]!.pubkey;
  const ok = decodeInstruction(closeToOwner, toDecodeContext(vectorRecord("close_to_owner").context));
  assert.deepEqual(ok.actions, [{ kind: "perp.account", venue: "percolator", op: "close", account: portfolio, rentRecipient: owner }]);
  assert.deepEqual(ok.flags, []);
  raw(closeToOwner, "closeRentRecipientNotVault", { vault: Keypair.generate().publicKey.toBase58() });
  raw(closeToOwner, "closeOwnerUnverified", { vault: owner, requireVerifiedPortfolioOwners: true });
});

test("all 24 real proof/ven04.json mainnet transactions decode every Percolator instruction to exact action and side", () => {
  const root = new URL("../../../../", import.meta.url);
  const proof = JSON.parse(readFileSync(new URL("proof/ven04.json", root), "utf8")) as {
    stepOrder: string[];
    steps: Record<string, { transaction: { path: string }; squads?: { transactionIndex: string } }>;
  };
  assert.equal(proof.stepOrder.length, 24);
  const bs58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const decodeBs58 = (s: string): Buffer => {
    let n = 0n;
    for (const ch of s) n = n * 58n + BigInt(bs58.indexOf(ch));
    const out: number[] = [];
    while (n > 0n) { out.push(Number(n & 0xffn)); n >>= 8n; }
    out.reverse();
    let lead = 0;
    for (const ch of s) { if (ch === "1") lead++; else break; }
    return Buffer.from([...Array(lead).fill(0), ...out]);
  };
  const SQUADS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
  const CREATE_DISC = Buffer.from("30fa4ea8d0e2dad3", "hex");

  let checkedSquadsMessages = 0;
  let checkedTopPercolator = 0;
  for (const step of proof.stepOrder) {
    const rec = proof.steps[step]!;
    const tx = JSON.parse(readFileSync(new URL(rec.transaction.path, root), "utf8")) as {
      transaction: {
        message: {
          header: { numRequiredSignatures: number; numReadonlySignedAccounts: number; numReadonlyUnsignedAccounts: number };
          accountKeys: Array<string | { pubkey: string }>;
          instructions: Array<{ programIdIndex: number; accounts: number[]; data: string }>;
        };
      };
    };
    const msg = tx.transaction.message;
    const keys = msg.accountKeys.map(k => (typeof k === "string" ? k : k.pubkey));
    const { numRequiredSignatures: numSig, numReadonlySignedAccounts: numRoSig, numReadonlyUnsignedAccounts: numRoUnsig } = msg.header;
    const isSigner = (i: number) => i < numSig;
    const isWritable = (i: number) => i < (numSig - numRoSig) || (i >= numSig && i < keys.length - numRoUnsig);
    for (const rawIx of msg.instructions) {
      const pid = keys[rawIx.programIdIndex]!;
      const data = decodeBs58(rawIx.data);
      if (pid === PERCOLATOR_PROGRAM_ID) {
        checkedTopPercolator++;
        const ix: Ix = {
          programId: pid,
          keys: rawIx.accounts.map(ai => ({ pubkey: keys[ai]!, isSigner: isSigner(ai), isWritable: isWritable(ai) })),
          dataB64: data.toString("base64"),
        };
        const res = decodeInstruction(ix, {
          vault: percolatorVen04.context.rig,
          percolatorPortfolioOwners: new Map([
            [percolatorVen04.context.vaultPortfolio, percolatorVen04.context.r1Vault],
            [percolatorVen04.context.counterpartyPortfolio, percolatorVen04.context.rig],
          ]),
          squadronKeys: new Set([percolatorVen04.context.rig]),
          requireVerifiedPortfolioOwners: true,
        });
        if (data[0] === 10) {
          assert.equal(res.flags[0]!.evidence.op, "refreshLeg", step);
          assert.equal(res.flags[0]!.evidence.mode, "refresh", step);
          assert.equal(res.flags[0]!.evidence.market, "BTC", step);
        } else {
          assert.deepEqual(res.flags, [], `${step} op=${data[0]}`);
          assert.notEqual(res.actions[0]!.kind, "unknown", `${step} op=${data[0]}`);
        }
      } else if (pid === SQUADS && data.subarray(0, 8).equals(CREATE_DISC)) {
        const msgLen = data.readUInt32LE(10);
        const compact = new Uint8Array(data.subarray(14, 14 + msgLen));
        const expected = percolatorVen04.storedMessages.find(m => m.step === step);
        if (expected) {
          checkedSquadsMessages++;
          assert.equal(Buffer.from(compact).toString("hex"), expected.compactHex, step);
          const decoded = decodeStoredMessage(compact, { encoding: "compact", context: toDecodeContext(expected.context) });
          assert.deepEqual(decoded.actions, expected.expectedActions, step);
          assert.deepEqual(decoded.flags, expected.expectedFlags, step);
        }
      }
    }
  }
  assert.equal(checkedSquadsMessages, 4);
  assert.equal(checkedTopPercolator, 10);
});
