import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { AccountInfo, Address, DecodedAction, Finding, Rpc, VerifiedRead } from "@opensquadron/contracts";
import { FindingSchema, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, verifiedDataHash } from "@opensquadron/contracts";
import { createCoinGecko } from "@opensquadron/market";
import { SolanaRpc } from "@opensquadron/solana";
import {
  TOKEN_2022_EXTENSION,
  checkToken,
  checkTokenHolders,
  checkTokenSecurity,
  createCmcTokenClient,
  decodeMintAccount,
  encodeBase58,
  extractTokenMints,
  inspectProposalTokens,
  inspectToken,
  parseCmcHoldersCount,
  parseCmcHoldersList,
  parseCmcSecurityDetail,
  parseCmcTokenGate,
  parseCoinGeckoTokenGate,
  readOnchainMint,
} from "@opensquadron/intel";
import type { OnchainMintRead, ProviderOutcome } from "@opensquadron/intel";

const DIR = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => readFileSync(join(DIR, "fixtures", `${name}.json`), "utf8");
const fixtureJson = (name: string): unknown => JSON.parse(fixture(name)) as unknown;

const NOW = Date.parse("2026-12-04T23:04:30.000Z");
const MAX_AGE_MS = 120_000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const POOL = "EmcrVz9WW3pWc6Zty1QMQ76RCjHnSdNpj54Muv6NMvNp";
const RPC_A = "https://rpc-primary.example.org";
const RPC_B = "https://rpc-secondary.example.net";
const SLOT = 477_540_000;

const AUTHORITY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const AUTHORITY_ADDR = encodeBase58(AUTHORITY_BYTES);
const HOOK_PROG_BYTES = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
const HOOK_PROG_ADDR = encodeBase58(HOOK_PROG_BYTES);
const ZERO_KEY = new Uint8Array(32);

function valid(finding: Finding): Finding {
  assert.deepEqual(FindingSchema.parse(finding), finding);
  return finding;
}

/** Build a valid SPL Token or Token-2022 mint account binary payload. */
function buildMintBytes(opts: {
  mintAuthority?: Uint8Array | null;
  freezeAuthority?: Uint8Array | null;
  supply?: bigint;
  decimals?: number;
  isInitialized?: boolean;
  extensions?: { type: number; data: Uint8Array }[];
  trailingZeroPad?: number;
} = {}): Uint8Array {
  const exts = opts.extensions ?? [];
  const hasTlv = exts.length > 0;
  const tlvLen = exts.reduce((sum, e) => sum + 4 + e.data.length, 0);
  const totalLen = (hasTlv ? 166 + tlvLen : 82) + (opts.trailingZeroPad ?? 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  if (opts.mintAuthority) {
    view.setUint32(0, 1, true);
    out.set(opts.mintAuthority, 4);
  }
  view.setBigUint64(36, opts.supply ?? 1_000_000_000n, true);
  out[44] = opts.decimals ?? 6;
  out[45] = opts.isInitialized === false ? 0 : 1;
  if (opts.freezeAuthority) {
    view.setUint32(46, 1, true);
    out.set(opts.freezeAuthority, 50);
  }
  if (hasTlv) {
    out[165] = 1; // AccountType::Mint
    let off = 166;
    for (const ext of exts) {
      view.setUint16(off, ext.type, true);
      view.setUint16(off + 2, ext.data.length, true);
      out.set(ext.data, off + 4);
      off += 4 + ext.data.length;
    }
  }
  return out;
}

function buildTransferFeeData(opts: {
  configAuthority?: Uint8Array | null;
  withdrawAuthority?: Uint8Array | null;
  olderBps?: number;
  newerBps?: number;
}): Uint8Array {
  const buf = new Uint8Array(108);
  const view = new DataView(buf.buffer);
  if (opts.configAuthority) buf.set(opts.configAuthority, 0);
  if (opts.withdrawAuthority) buf.set(opts.withdrawAuthority, 32);
  view.setBigUint64(72, 600n, true);
  view.setBigUint64(80, 1_000_000n, true);
  view.setUint16(88, opts.olderBps ?? 250, true);
  view.setBigUint64(90, 650n, true);
  view.setBigUint64(98, 1_000_000n, true);
  view.setUint16(106, opts.newerBps ?? 250, true);
  return buf;
}

function buildTransferHookData(opts: {
  authority?: Uint8Array | null;
  programId?: Uint8Array | null;
}): Uint8Array {
  const buf = new Uint8Array(64);
  if (opts.authority) buf.set(opts.authority, 0);
  if (opts.programId) buf.set(opts.programId, 32);
  return buf;
}

function accountInfo(mint: Address, bytes: Uint8Array, owner: Address = TOKEN_PROGRAM_ID): AccountInfo {
  return {
    address: mint,
    owner,
    lamports: "1461600",
    executable: false,
    dataB64: Buffer.from(bytes).toString("base64"),
    slot: SLOT,
  };
}

/** Build a real SolanaRpc backed by an offline injected fetch for two independent RPC hosts. */
function makeTwoEndpointRpc(
  perHostAccount: (host: string, address: Address) => AccountInfo | null,
  endpoints: [string, string] = [RPC_A, RPC_B],
): Rpc {
  const offlineFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const host = new URL(url).origin;
    const req = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params: [string[]] };
    assert.equal(req.method, "getMultipleAccounts");
    const keys = req.params[0];
    const values = keys.map((key) => {
      const info = perHostAccount(host, key);
      if (!info) return null;
      return {
        owner: info.owner,
        lamports: Number(info.lamports),
        executable: info.executable,
        data: [info.dataB64, "base64"],
      };
    });
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { context: { slot: SLOT }, value: values } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return new SolanaRpc([...endpoints], { fetch: offlineFetch });
}

function makeFixtureFetch(routes: Record<string, { status?: number; body: string }>): {
  fetch: typeof globalThis.fetch;
  calls: { method: string; url: string }[];
} {
  const calls: { method: string; url: string }[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    const parsed = new URL(url);
    const key = `${method} ${parsed.pathname}`;
    const route = routes[key];
    if (!route) return new Response("not found", { status: 404 });
    return new Response(route.body, {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetchImpl, calls };
}

// ---- 1. Acceptance criterion & core security checks ----

test("acceptance: a token with an active freeze authority gives review", async () => {
  const usdcMint = accountInfo(USDC, buildMintBytes({
    mintAuthority: AUTHORITY_BYTES,
    freezeAuthority: AUTHORITY_BYTES,
    decimals: 6,
  }));
  const rpc = makeTwoEndpointRpc(() => usdcMint);
  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${USDC}/info`]: { body: fixture("cg-token-info-usdc") },
  });
  const cmcWire = makeFixtureFetch({
    "GET /v1/dex/security/detail": { body: fixture("cmc-security-usdc") },
    "POST /v1/dex/holders/list": { body: fixture("cmc-holders-list-usdc") },
    "GET /v1/dex/holders/count": { body: fixture("cmc-holders-count-usdc") },
  });

  const coingecko = createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW });
  const cmc = createCmcTokenClient({ gate: fixtureJson("m1-gate"), apiKey: "test-cmc", fetch: cmcWire.fetch, now: () => NOW });

  const result = await inspectToken({
    mint: USDC,
    rpc,
    coingecko,
    coingeckoGate: fixtureJson("m2-gate"),
    cmc,
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });

  const [sec, holders] = result.findings.map(valid);
  assert.equal(sec!.check, "token.security");
  assert.equal(sec!.verdict, "review");
  assert.equal(sec!.code, "TOKEN_SECURITY");
  assert.equal(sec!.inputs.freezeAuthority, AUTHORITY_ADDR);
  assert.equal(sec!.inputs.tokenProgramKind, "spl-token");
  assert.ok(JSON.parse(sec!.inputs.reasons!).includes("freezeAuthorityActive"));
  // Chain verified from both endpoints, plus CoinGecko and CMC sources recorded.
  assert.deepEqual(sec!.sources.map((s) => s.source), ["chain", "chain", "coingecko", "cmc"]);

  // USDC holder concentration is ~36.98% top-10 and ~20.07% top-1, below default 50%/25% limits.
  assert.equal(holders!.check, "token.holders");
  assert.equal(holders!.verdict, "pass");
  assert.equal(holders!.inputs.cmcTop10Pct, "36.97939752");
  assert.equal(holders!.inputs.coingeckoTop10Pct, "36.9616");
  assert.equal(holders!.inputs.top10HolderPct, "36.97939752");
});

test("a freeze-authority-only token (no mint authority, clean providers) still gives review", async () => {
  const freezeOnly = accountInfo(BONK, buildMintBytes({
    mintAuthority: null,
    freezeAuthority: AUTHORITY_BYTES,
    decimals: 5,
  }));
  const rpc = makeTwoEndpointRpc(() => freezeOnly);
  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") },
  });
  const cmcWire = makeFixtureFetch({
    "GET /v1/dex/security/detail": { body: fixture("cmc-security-bonk") },
    "POST /v1/dex/holders/list": { body: fixture("cmc-holders-list-bonk") },
    "GET /v1/dex/holders/count": { body: fixture("cmc-holders-count-bonk") },
  });

  const result = await inspectToken({
    mint: BONK,
    rpc,
    coingecko: createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW }),
    coingeckoGate: fixtureJson("m2-gate"),
    cmc: createCmcTokenClient({ gate: fixtureJson("m1-gate"), apiKey: "test-cmc", fetch: cmcWire.fetch, now: () => NOW }),
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });

  const sec = valid(result.findings[0]!);
  assert.equal(sec.verdict, "review");
  assert.equal(sec.code, "TOKEN_SECURITY");
  assert.equal(sec.inputs.mintAuthority, "none");
  assert.equal(sec.inputs.freezeAuthority, AUTHORITY_ADDR);
  const reasons = JSON.parse(sec.inputs.reasons!) as string[];
  assert.ok(reasons.includes("freezeAuthorityActive"));
  // Also flags disagreement because CoinGecko reported freeze_authority: "no".
  assert.ok(reasons.includes("authorityDisagreement:coingeckoFreeze"));
});

test("clean SPL token with revoked authorities, healthy providers and low concentration passes both checks", async () => {
  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null, decimals: 5 }));
  const rpc = makeTwoEndpointRpc(() => bonkMint);
  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") },
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/pools`]: { body: fixture("cg-pools") },
    [`GET /api/v3/onchain/networks/solana/pools/${POOL}`]: { body: fixture("cg-pool-detail") },
  });
  const cmcWire = makeFixtureFetch({
    "GET /v1/dex/security/detail": { body: fixture("cmc-security-bonk") },
    "POST /v1/dex/holders/list": { body: fixture("cmc-holders-list-bonk") },
    "GET /v1/dex/holders/count": { body: fixture("cmc-holders-count-bonk") },
  });

  const result = await inspectToken({
    mint: BONK,
    rpc,
    coingecko: createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW }),
    coingeckoGate: fixtureJson("m2-gate"),
    cmc: createCmcTokenClient({ gate: fixtureJson("m1-gate"), apiKey: "test-cmc", fetch: cmcWire.fetch, now: () => NOW }),
    includePoolDetail: true,
    minLockedLiquidityPct: "50",
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });

  const [sec, holders] = result.findings.map(valid);
  assert.equal(sec!.verdict, "pass");
  assert.equal(sec!.code, undefined);
  assert.equal(sec!.inputs.poolLockedLiquidityPct, "82.5");
  assert.equal(holders!.verdict, "pass");
  assert.equal(holders!.code, undefined);
  assert.equal(holders!.inputs.top10HolderPct, "40.7219");
});

// ---- 2. Token-2022 mints (transfer hook, transfer fee, permanent delegate, clean metadata-only) ----

test("Token-2022 mint with transfer hook gives review even when mint and freeze authorities are revoked", async () => {
  const hookMint = accountInfo(
    BONK,
    buildMintBytes({
      mintAuthority: null,
      freezeAuthority: null,
      extensions: [{
        type: TOKEN_2022_EXTENSION.TransferHook,
        data: buildTransferHookData({ authority: AUTHORITY_BYTES, programId: HOOK_PROG_BYTES }),
      }],
    }),
    TOKEN_2022_PROGRAM_ID,
  );
  const decoded = decodeMintAccount(hookMint);
  assert.equal(decoded.programKind, "token-2022");
  assert.equal(decoded.extensions.transferHook?.programId, HOOK_PROG_ADDR);
  assert.equal(decoded.extensions.transferHook?.authority, AUTHORITY_ADDR);

  const chain = await readOnchainMint(makeTwoEndpointRpc(() => hookMint), BONK, { now: () => NOW });
  const cg = createCoinGecko({
    plan: "pro",
    apiKey: "test-cg",
    fetch: makeFixtureFetch({
      [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") },
    }).fetch,
    now: () => NOW,
  });
  const cmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  const sec = valid(checkTokenSecurity({
    mint: BONK,
    chain,
    coingeckoInfo: { status: "ok", reading: await cg.onchainTokenInfo(BONK) },
    cmcSecurity: cmcSec,
  }, { now: NOW, maxAgeMs: MAX_AGE_MS }));

  assert.equal(sec.verdict, "review");
  assert.equal(sec.code, "TOKEN_SECURITY");
  assert.equal(sec.inputs.tokenProgram, TOKEN_2022_PROGRAM_ID);
  assert.equal(sec.inputs.transferHookProgram, HOOK_PROG_ADDR);
  assert.ok(JSON.parse(sec.inputs.reasons!).includes("token2022TransferHook"));
});

test("Token-2022 mint with transfer fee gives review (both active fee bps and 0-bps configurable fee)", async () => {
  const feeMint = accountInfo(
    BONK,
    buildMintBytes({
      mintAuthority: null,
      freezeAuthority: null,
      extensions: [{
        type: TOKEN_2022_EXTENSION.TransferFeeConfig,
        data: buildTransferFeeData({ configAuthority: AUTHORITY_BYTES, olderBps: 420, newerBps: 269 }),
      }],
    }),
    TOKEN_2022_PROGRAM_ID,
  );
  const zeroFeeConfigurableMint = accountInfo(
    BONK,
    buildMintBytes({
      mintAuthority: null,
      freezeAuthority: null,
      extensions: [{
        type: TOKEN_2022_EXTENSION.TransferFeeConfig,
        data: buildTransferFeeData({ configAuthority: AUTHORITY_BYTES, olderBps: 0, newerBps: 0 }),
      }],
    }),
    TOKEN_2022_PROGRAM_ID,
  );

  const cmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  for (const [label, acc, expectedNewer] of [
    ["activeFee", feeMint, "269"],
    ["configurableZeroFee", zeroFeeConfigurableMint, "0"],
  ] as const) {
    const chain = await readOnchainMint(makeTwoEndpointRpc(() => acc), BONK, { now: () => NOW });
    const sec = valid(checkTokenSecurity({ mint: BONK, chain, cmcSecurity: cmcSec }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
    assert.equal(sec.verdict, "review", label);
    assert.equal(sec.code, "TOKEN_SECURITY", label);
    assert.equal(sec.inputs.transferFeeNewerBps, expectedNewer, label);
    assert.ok(JSON.parse(sec.inputs.reasons!).includes("token2022TransferFee"), label);
  }
});

test("Token-2022 mint with only metadata extensions and no authorities passes, including 2-byte zero padding", async () => {
  const metadataPointer = new Uint8Array(64);
  metadataPointer.set(ZERO_KEY, 0);
  metadataPointer.set(AUTHORITY_BYTES, 32);
  const cleanT22 = accountInfo(
    BONK,
    buildMintBytes({
      mintAuthority: null,
      freezeAuthority: null,
      extensions: [{ type: TOKEN_2022_EXTENSION.MetadataPointer, data: metadataPointer }],
      trailingZeroPad: 2,
    }),
    TOKEN_2022_PROGRAM_ID,
  );
  const chain = await readOnchainMint(makeTwoEndpointRpc(() => cleanT22), BONK, { now: () => NOW });
  const cmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  const sec = valid(checkTokenSecurity({ mint: BONK, chain, cmcSecurity: cmcSec }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(sec.verdict, "pass");
  assert.equal(sec.inputs.tokenProgramKind, "token-2022");
  assert.deepEqual(JSON.parse(sec.inputs.extensions!), ["metadataPointer"]);
});

test("Token-2022 permanent delegate, default frozen, non-transferable and pausable extensions give review", async () => {
  const cmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  const cases: [string, { type: number; data: Uint8Array }, string][] = [
    ["permanentDelegate", { type: TOKEN_2022_EXTENSION.PermanentDelegate, data: AUTHORITY_BYTES }, "token2022PermanentDelegate"],
    ["defaultFrozen", { type: TOKEN_2022_EXTENSION.DefaultAccountState, data: Uint8Array.of(2) }, "token2022DefaultFrozen"],
    ["nonTransferable", { type: TOKEN_2022_EXTENSION.NonTransferable, data: new Uint8Array(0) }, "token2022NonTransferable"],
    ["pausable", { type: TOKEN_2022_EXTENSION.PausableConfig, data: Uint8Array.from([...AUTHORITY_BYTES, 1]) }, "token2022Pausable"],
  ];
  for (const [name, ext, expectedReason] of cases) {
    const acc = accountInfo(BONK, buildMintBytes({ extensions: [ext] }), TOKEN_2022_PROGRAM_ID);
    const chain = await readOnchainMint(makeTwoEndpointRpc(() => acc), BONK, { now: () => NOW });
    const sec = valid(checkTokenSecurity({ mint: BONK, chain, cmcSecurity: cmcSec }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
    assert.equal(sec.verdict, "review", name);
    assert.equal(sec.code, "TOKEN_SECURITY", name);
    assert.ok(JSON.parse(sec.inputs.reasons!).includes(expectedReason), name);
  }
});

// ---- 3. Two-endpoint RPC mismatch & credential sanitization ----

test("RPC endpoint mismatch on mint account is an unacknowledgeable stop", async () => {
  const cleanBytes = buildMintBytes({ mintAuthority: null, freezeAuthority: null });
  const freezeBytes = buildMintBytes({ mintAuthority: null, freezeAuthority: AUTHORITY_BYTES });
  const rpc = makeTwoEndpointRpc((host) =>
    accountInfo(BONK, host === RPC_A ? cleanBytes : freezeBytes));

  const chain = await readOnchainMint(rpc, BONK, { now: () => NOW });
  assert.equal(chain.status, "mismatch");
  const sec = valid(checkTokenSecurity({ mint: BONK, chain }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(sec.verdict, "stop");
  assert.equal(sec.code, "ENDPOINT_MISMATCH");
  assert.equal(sec.inputs.acknowledgeable, "false");
});

test("RPC endpoints with same host are refused as mismatch and URL queries are stripped", async () => {
  const bytes = buildMintBytes({ mintAuthority: null, freezeAuthority: null });
  const fakeHash = await verifiedDataHash(bytes);
  const badRead: VerifiedRead = {
    match: true,
    endpoints: ["https://rpc.example.org/?secret=one", "https://RPC.EXAMPLE.ORG:443/path?secret=two"],
    accounts: [{ address: BONK, dataHash: fakeHash, slot: SLOT }],
  };
  const chain: OnchainMintRead = {
    status: "ok",
    mint: decodeMintAccount(accountInfo(BONK, bytes)),
    read: badRead,
    observedAt: NOW,
  };
  const sec = valid(checkTokenSecurity({ mint: BONK, chain }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(sec.verdict, "stop");
  assert.equal(sec.code, "ENDPOINT_MISMATCH");
  assert.equal(sec.inputs.acknowledgeable, "false");
  assert.ok(!JSON.stringify(sec).includes("secret="));
});

// ---- 4. Provider down, no data, stale -> ALWAYS review with reason, NEVER pass ----

test("a provider that is down, rate-limited, stale or has no data gives review with reason, never pass", async () => {
  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null, decimals: 5 }));
  const rpc = makeTwoEndpointRpc(() => bonkMint);
  const m1Gate = fixtureJson("m1-gate");
  const m2Gate = fixtureJson("m2-gate");

  // Case A: CMC HTTP 500 (provider down), CoinGecko healthy.
  const cmcDown = await inspectToken({
    mint: BONK,
    rpc,
    coingecko: createCoinGecko({
      plan: "pro",
      apiKey: "test-cg",
      fetch: makeFixtureFetch({ [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") } }).fetch,
      now: () => NOW,
    }),
    coingeckoGate: m2Gate,
    cmc: createCmcTokenClient({
      gate: m1Gate,
      apiKey: "test-cmc",
      fetch: makeFixtureFetch({
        "GET /v1/dex/security/detail": { status: 500, body: "server error" },
        "POST /v1/dex/holders/list": { status: 500, body: "server error" },
        "GET /v1/dex/holders/count": { status: 500, body: "server error" },
      }).fetch,
      now: () => NOW,
    }),
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });
  for (const f of cmcDown.findings.map(valid)) {
    assert.equal(f.verdict, "review");
    assert.equal(f.code, "DATA_STALE");
    assert.ok(f.inputs.reason?.includes("http_500"));
  }

  // Case B: CMC 200 with empty data (no data for token).
  const cmcEmpty = await inspectToken({
    mint: BONK,
    rpc,
    coingecko: createCoinGecko({
      plan: "pro",
      apiKey: "test-cg",
      fetch: makeFixtureFetch({ [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") } }).fetch,
      now: () => NOW,
    }),
    coingeckoGate: m2Gate,
    cmc: createCmcTokenClient({
      gate: m1Gate,
      apiKey: "test-cmc",
      fetch: makeFixtureFetch({
        "GET /v1/dex/security/detail": { body: fixture("cmc-security-empty") },
        "POST /v1/dex/holders/list": { body: JSON.stringify({ data: { holders: [] }, status: { timestamp: "2026-12-04T23:04:17.281Z", error_code: "0" } }) },
        "GET /v1/dex/holders/count": { body: fixture("cmc-holders-count-bonk") },
      }).fetch,
      now: () => NOW,
    }),
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });
  assert.equal(valid(cmcEmpty.findings[0]!).verdict, "review");
  assert.equal(cmcEmpty.findings[0]!.inputs.reason, "cmc:tokenNotIndexed");
  assert.equal(valid(cmcEmpty.findings[1]!).verdict, "review");
  assert.equal(cmcEmpty.findings[1]!.inputs.reason, "cmcHolders:holdersListEmpty");

  // Case C: CoinGecko 404 (token not indexed).
  const cgMissing = await inspectToken({
    mint: BONK,
    rpc,
    coingecko: createCoinGecko({
      plan: "pro",
      apiKey: "test-cg",
      fetch: makeFixtureFetch({}).fetch,
      now: () => NOW,
    }),
    coingeckoGate: m2Gate,
    cmc: createCmcTokenClient({
      gate: m1Gate,
      apiKey: "test-cmc",
      fetch: makeFixtureFetch({
        "GET /v1/dex/security/detail": { body: fixture("cmc-security-bonk") },
        "POST /v1/dex/holders/list": { body: fixture("cmc-holders-list-bonk") },
        "GET /v1/dex/holders/count": { body: fixture("cmc-holders-count-bonk") },
      }).fetch,
      now: () => NOW,
    }),
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });
  assert.equal(valid(cgMissing.findings[0]!).verdict, "review");
  assert.equal(cgMissing.findings[0]!.inputs.reason, "coingecko:tokenNotIndexed");
  assert.equal(valid(cgMissing.findings[1]!).verdict, "review");
  assert.equal(cgMissing.findings[1]!.inputs.reason, "coingecko:tokenNotIndexed");

  // Case D: Zero proved providers -> review, never pass.
  const noProviders = await inspectToken({
    mint: BONK,
    rpc,
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });
  assert.equal(valid(noProviders.findings[0]!).verdict, "review");
  assert.equal(noProviders.findings[0]!.inputs.reason, "noProvedProvider");
  assert.equal(valid(noProviders.findings[1]!).verdict, "review");
  assert.equal(noProviders.findings[1]!.inputs.reason, "missingTop10HolderPct");
});

// ---- 5. Tier-gate enforcement (G-M1 and G-M2) ----

test("gate enforcement: reduced G-M1 gate and unproved G-M2 plan issue zero outbound requests", async () => {
  const m1Full = parseCmcTokenGate(fixtureJson("m1-gate"));
  assert.equal(m1Full.securityDetail, true);
  assert.equal(m1Full.holdersList, true);
  assert.equal(m1Full.holdersCount, true);

  const m1Reduced = parseCmcTokenGate(fixtureJson("m1-reduced-gate"));
  assert.equal(m1Reduced.securityDetail, false);
  assert.equal(m1Reduced.holdersList, false);
  assert.equal(m1Reduced.holdersCount, false);

  const m2Pro = parseCoinGeckoTokenGate(fixtureJson("m2-gate"), "pro");
  assert.equal(m2Pro.onchainTokenInfo, true);
  assert.equal(m2Pro.pools, true);
  assert.equal(m2Pro.poolDetail, true);

  const m2Free = parseCoinGeckoTokenGate(fixtureJson("m2-gate"), "demo");
  assert.equal(m2Free.keyAccepted, false);
  assert.equal(m2Free.onchainTokenInfo, false);

  const cmcWire = makeFixtureFetch({});
  const cgWire = makeFixtureFetch({});
  const cmc = createCmcTokenClient({ gate: fixtureJson("m1-reduced-gate"), apiKey: "test-cmc", fetch: cmcWire.fetch, now: () => NOW });
  const cg = createCoinGecko({ plan: "demo", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW });

  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null }));
  const result = await inspectToken({
    mint: BONK,
    rpc: makeTwoEndpointRpc(() => bonkMint),
    coingecko: cg,
    coingeckoGate: fixtureJson("m2-gate"),
    cmc,
    includePoolDetail: true,
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });

  assert.equal(cmcWire.calls.length, 0);
  assert.equal(cgWire.calls.length, 0);
  assert.equal(result.cmcSecurity.status, "disabled");
  assert.equal(result.coingeckoInfo.status, "disabled");
  assert.equal(result.coingeckoPoolDetail?.status, "disabled");
  assert.equal(valid(result.findings[0]!).verdict, "review");
});

test("expired G-M1 gate makes zero HTTP requests and gives review", async () => {
  const expiredGate = {
    ...(fixtureJson("m1-gate") as Record<string, unknown>),
    expiresAt: "2026-12-04T20:00:00.000Z",
  };
  const cmcWire = makeFixtureFetch({});
  const cmc = createCmcTokenClient({ gate: expiredGate, apiKey: "test-cmc", fetch: cmcWire.fetch, now: () => NOW });
  const secOutcome = await cmc.securityDetail(BONK);
  assert.equal(cmcWire.calls.length, 0);
  assert.equal(secOutcome.status, "unavailable");
  assert.equal(secOutcome.reason, "gateExpired");
});

// ---- 6. Holder concentration boundaries & exact decimal math ----

test("holder concentration: exact thresholds pass on equality and review when exceeded", () => {
  const mkHolders = (top10Pct: string, top1Pct: string): ProviderOutcome<{ mint: Address; top10Pct: string; top1Pct: string; returnedCount: number; topHolders: [] }> => ({
    status: "ok",
    reading: {
      value: { mint: BONK, top10Pct, top1Pct, returnedCount: 10, topHolders: [] },
      source: "cmc",
      observedAt: NOW - 1_000,
      sourceAt: NOW - 2_000,
      stale: false,
      endpoint: "https://pro-api.coinmarketcap.com/v1/dex/holders/list",
    },
  });
  const mkCount = (count: number): ProviderOutcome<number> => ({
    status: "ok",
    reading: {
      value: count,
      source: "cmc",
      observedAt: NOW - 1_000,
      sourceAt: NOW - 2_000,
      stale: false,
      endpoint: "https://pro-api.coinmarketcap.com/v1/dex/holders/count",
    },
  });

  // Exact edges pass.
  assert.equal(valid(checkTokenHolders({ mint: BONK, cmcHolders: mkHolders("50", "25"), cmcHoldersCount: mkCount(100) }, { now: NOW, maxAgeMs: MAX_AGE_MS })).verdict, "pass");
  // One ten-thousandth over triggers review.
  const overTop10 = valid(checkTokenHolders({ mint: BONK, cmcHolders: mkHolders("50.0001", "25"), cmcHoldersCount: mkCount(100) }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(overTop10.verdict, "review");
  assert.equal(overTop10.code, "TOKEN_SECURITY");
  assert.equal(overTop10.inputs.reason, "top10ConcentrationHigh");

  const overTop1 = valid(checkTokenHolders({ mint: BONK, cmcHolders: mkHolders("40", "25.00000001"), cmcHoldersCount: mkCount(100) }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(overTop1.verdict, "review");
  assert.equal(overTop1.inputs.reason, "top1ConcentrationHigh");

  const lowCount = valid(checkTokenHolders({ mint: BONK, cmcHolders: mkHolders("40", "10"), cmcHoldersCount: mkCount(99) }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(lowCount.verdict, "review");
  assert.equal(lowCount.inputs.reason, "holderCountLow");

  // Concentrated fixture gives review.
  const parsedConcentrated = parseCmcHoldersList(fixture("cmc-holders-list-concentrated"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/holders/list", MAX_AGE_MS);
  assert.equal(parsedConcentrated.status, "ok");
  assert.equal(parsedConcentrated.reading.value.top10Pct, "66.75");
  assert.equal(parsedConcentrated.reading.value.top1Pct, "35.5");
  const concFinding = valid(checkTokenHolders({ mint: BONK, cmcHolders: parsedConcentrated, cmcHoldersCount: parseCmcHoldersCount(fixture("cmc-holders-count-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/holders/count", MAX_AGE_MS) }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(concFinding.verdict, "review");
  assert.equal(concFinding.code, "TOKEN_SECURITY");
});

// ---- 7. Critical security flags (stop), proposal mint extraction & validation ----

test("critical honeypot / rug-pull signals produce stop with TOKEN_SECURITY", async () => {
  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null }));
  const chain = await readOnchainMint(makeTwoEndpointRpc(() => bonkMint), BONK, { now: () => NOW });
  const cmcHoneypot = parseCmcSecurityDetail(fixture("cmc-security-honeypot"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  const sec = valid(checkTokenSecurity({ mint: BONK, chain, cmcSecurity: cmcHoneypot }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(sec.verdict, "stop");
  assert.equal(sec.code, "TOKEN_SECURITY");
  const reasons = JSON.parse(sec.inputs.reasons!) as string[];
  assert.ok(reasons.includes("rugPull"));
  assert.ok(reasons.includes("cmcCriticalRisk:honeypot"));
  assert.ok(reasons.includes("transferTax:buy"));
  assert.ok(reasons.includes("transferTax:sell"));
});

test("extractTokenMints and inspectProposalTokens deduplicate SPL mints and skip native SOL", async () => {
  const actions: DecodedAction[] = [
    { kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: USDC, to: BONK, amount: "1" },
    { kind: "swap", sell: { mint: "SOL", symbol: "SOL", decimals: 9 }, buy: { mint: BONK, symbol: "BONK", decimals: 5 }, sellAmount: "1", minBuyAmount: "100", route: "Orca" },
    { kind: "transfer", asset: { mint: USDC, symbol: "USDC", decimals: 6 }, from: USDC, to: BONK, amount: "50" },
    { kind: "transfer", asset: { mint: USDC, symbol: "USDC", decimals: 6 }, from: USDC, to: BONK, amount: "10" },
  ];
  assert.deepEqual(extractTokenMints(actions), [BONK, USDC]);

  const bonkMint = accountInfo(BONK, buildMintBytes({ decimals: 5 }));
  const usdcMint = accountInfo(USDC, buildMintBytes({ mintAuthority: AUTHORITY_BYTES, freezeAuthority: AUTHORITY_BYTES, decimals: 6 }));
  const rpc = makeTwoEndpointRpc((_, addr) => (addr === BONK ? bonkMint : addr === USDC ? usdcMint : null));
  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") },
    [`GET /api/v3/onchain/networks/solana/tokens/${USDC}/info`]: { body: fixture("cg-token-info-usdc") },
  });
  const findings = await inspectProposalTokens(actions, {
    rpc,
    coingecko: createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW }),
    coingeckoGate: fixtureJson("m2-gate"),
    now: () => NOW,
    maxAgeMs: MAX_AGE_MS,
  });
  assert.equal(findings.length, 4);
  assert.deepEqual(findings.map((f) => [f.inputs.mint, f.check, f.verdict]), [
    [BONK, "token.security", "pass"],
    [BONK, "token.holders", "pass"],
    [USDC, "token.security", "review"],
    [USDC, "token.holders", "pass"],
  ]);
});

test("stale readings, future timestamps and stale holder snapshots give review, never pass", async () => {
  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null, decimals: 5 }));
  const chain = await readOnchainMint(makeTwoEndpointRpc(() => bonkMint), BONK, { now: () => NOW });
  const staleCmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW + 300_000, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);
  const sec = valid(checkTokenSecurity({ mint: BONK, chain, cmcSecurity: staleCmcSec }, { now: NOW + 300_000, maxAgeMs: MAX_AGE_MS }));
  assert.equal(sec.verdict, "review");
  assert.equal(sec.code, "DATA_STALE");

  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: { body: fixture("cg-token-info-bonk") },
  });
  const cg = createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW });
  const cgReading = await cg.onchainTokenInfo(BONK);
  // holders.lastUpdated is 22:53:12Z, which is > 10 minutes before NOW (23:04:30Z).
  const staleHolders = valid(checkTokenHolders(
    { mint: BONK, coingeckoInfo: { status: "ok", reading: cgReading } },
    { now: NOW, maxAgeMs: MAX_AGE_MS, holdersMaxAgeMs: 60_000 },
  ));
  assert.equal(staleHolders.verdict, "review");
  assert.equal(staleHolders.code, "DATA_STALE");
  assert.equal(staleHolders.inputs.reason, "coingecko:holdersStale");

  // Missing holders field on CoinGecko info gives review, never pass.
  const withoutHolders = { ...cgReading, value: { ...cgReading.value, holders: undefined } };
  const missingHolders = valid(checkTokenHolders(
    { mint: BONK, coingeckoInfo: { status: "ok", reading: withoutHolders } },
    { now: NOW, maxAgeMs: MAX_AGE_MS },
  ));
  assert.equal(missingHolders.verdict, "review");
  assert.equal(missingHolders.code, "DATA_STALE");
  assert.equal(missingHolders.inputs.reason, "coingecko:missingHolderDistribution");
});

test("missing, uninitialized, wrong-program or truncated mint accounts give review, never pass", async () => {
  const cmcSec = parseCmcSecurityDetail(fixture("cmc-security-bonk"), BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/security/detail", MAX_AGE_MS);

  const missingChain = await readOnchainMint(makeTwoEndpointRpc(() => null), BONK, { now: () => NOW });
  assert.equal(missingChain.status, "missing");
  assert.equal(valid(checkTokenSecurity({ mint: BONK, chain: missingChain, cmcSecurity: cmcSec }, { now: NOW, maxAgeMs: MAX_AGE_MS })).verdict, "review");

  const uninitAcc = accountInfo(BONK, buildMintBytes({ isInitialized: false }));
  const uninitChain = await readOnchainMint(makeTwoEndpointRpc(() => uninitAcc), BONK, { now: () => NOW });
  assert.equal(uninitChain.status, "invalid");
  assert.equal(valid(checkTokenSecurity({ mint: BONK, chain: uninitChain, cmcSecurity: cmcSec }, { now: NOW, maxAgeMs: MAX_AGE_MS })).inputs.reason, "chain:invalidMintAccount");

  const wrongOwnerAcc = accountInfo(BONK, buildMintBytes(), "11111111111111111111111111111111");
  assert.throws(() => decodeMintAccount(wrongOwnerAcc), /not owned by SPL Token/);

  const truncatedTlv = new Uint8Array(172);
  truncatedTlv[45] = 1;
  truncatedTlv[165] = 1;
  new DataView(truncatedTlv.buffer).setUint16(166, TOKEN_2022_EXTENSION.TransferHook, true);
  new DataView(truncatedTlv.buffer).setUint16(168, 64, true); // claims 64 bytes, only 2 follow
  assert.throws(() => decodeMintAccount(accountInfo(BONK, truncatedTlv, TOKEN_2022_PROGRAM_ID)), /Truncated/);
});

test("CoinGecko honeypot stops; low locked liquidity reviews; CMC holders over 100% does not throw", async () => {
  const bonkMint = accountInfo(BONK, buildMintBytes({ mintAuthority: null, freezeAuthority: null, decimals: 5 }));
  const chain = await readOnchainMint(makeTwoEndpointRpc(() => bonkMint), BONK, { now: () => NOW });
  const cgWire = makeFixtureFetch({
    [`GET /api/v3/onchain/networks/solana/tokens/${BONK}/info`]: {
      body: fixture("cg-token-info-bonk").replace('"is_honeypot": "unknown"', '"is_honeypot": "yes"'),
    },
    [`GET /api/v3/onchain/networks/solana/pools/${POOL}`]: { body: fixture("cg-pool-detail") },
  });
  const cg = createCoinGecko({ plan: "pro", apiKey: "test-cg", fetch: cgWire.fetch, now: () => NOW });
  const honeypotInfo = await cg.onchainTokenInfo(BONK);
  const poolDetail = await cg.poolDetail(POOL);

  const stopFinding = valid(checkTokenSecurity(
    { mint: BONK, chain, coingeckoInfo: { status: "ok", reading: honeypotInfo } },
    { now: NOW, maxAgeMs: MAX_AGE_MS },
  ));
  assert.equal(stopFinding.verdict, "stop");
  assert.equal(stopFinding.code, "TOKEN_SECURITY");
  assert.equal(stopFinding.inputs.reason, "honeypot");

  const lowLockFinding = valid(checkTokenSecurity(
    {
      mint: BONK,
      chain,
      coingeckoInfo: { status: "ok", reading: { ...honeypotInfo, value: { ...honeypotInfo.value, isHoneypot: "no" } } },
      coingeckoPoolDetail: { status: "ok", reading: poolDetail },
    },
    { now: NOW, maxAgeMs: MAX_AGE_MS, minLockedLiquidityPct: "90" },
  ));
  assert.equal(lowLockFinding.verdict, "review");
  assert.equal(lowLockFinding.inputs.reason, "lowLockedLiquidity");

  // Upstream rounded holder shares summing above 100% must produce review, not throw.
  const overHundred = JSON.stringify({
    data: {
      holders: [
        { walletAddress: "7VHUFJHWu2CuExkJcJrzhQPJ2oygupTWkL2A2For4BmE", tokenAddress: BONK, platformId: 16, percent: "60.0001" },
        { walletAddress: "H8BgJgae6qhMtf7BM2JtddywSQt11WdxHHxkGLNX5hss", tokenAddress: BONK, platformId: 16, percent: "40.0001" },
      ],
    },
    status: { timestamp: "2026-12-04T23:04:17.281Z", error_code: "0" },
  });
  const parsed = parseCmcHoldersList(overHundred, BONK, NOW, "https://pro-api.coinmarketcap.com/v1/dex/holders/list", MAX_AGE_MS);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.reading.value.top10Pct, "100.0002");
  const overFinding = valid(checkTokenHolders({ mint: BONK, cmcHolders: parsed }, { now: NOW, maxAgeMs: MAX_AGE_MS }));
  assert.equal(overFinding.verdict, "review");
  assert.equal(overFinding.inputs.reason, "top10ConcentrationHigh");
});

test("real committed proof/gates/m1.json and proof/gates/m2.json parse cleanly with expected served endpoints", () => {
  const repoRoot = join(DIR, "..", "..", "..", "..");
  const realM1 = JSON.parse(readFileSync(join(repoRoot, "proof", "gates", "m1.json"), "utf8")) as unknown;
  const realM2 = JSON.parse(readFileSync(join(repoRoot, "proof", "gates", "m2.json"), "utf8")) as unknown;
  const cmcGate = parseCmcTokenGate(realM1);
  assert.equal(cmcGate.securityDetail, true);
  assert.equal(cmcGate.holdersList, true);
  assert.equal(cmcGate.holdersCount, true);
  assert.equal(cmcGate.rateLimitMinute, 50);

  const cgPro = parseCoinGeckoTokenGate(realM2, "pro");
  assert.equal(cgPro.keyAccepted, true);
  assert.equal(cgPro.onchainTokenInfo, true);
  assert.equal(cgPro.pools, true);
  assert.equal(cgPro.poolDetail, true);

  const cgFree = parseCoinGeckoTokenGate(realM2, "demo");
  assert.equal(cgFree.keyAccepted, false);
  assert.equal(cgFree.onchainTokenInfo, false);
});

test("invalid inputs throw RangeError instead of guessing", () => {
  assert.throws(() => checkToken({ mint: "not-a-mint" }, { now: NOW, maxAgeMs: MAX_AGE_MS }), RangeError);
  assert.throws(() => checkToken({ mint: BONK }, { now: -1, maxAgeMs: MAX_AGE_MS }), RangeError);
  assert.throws(() => checkToken({ mint: BONK }, { now: NOW, maxAgeMs: MAX_AGE_MS, maxTop10HolderPct: "101" }), RangeError);
  assert.throws(() => checkToken({ mint: BONK }, { now: NOW, maxAgeMs: MAX_AGE_MS, maxTop1HolderPct: "-5" }), RangeError);
  assert.throws(() => checkToken({ mint: BONK }, { now: NOW, maxAgeMs: MAX_AGE_MS, minHolderCount: -1 }), RangeError);
});
