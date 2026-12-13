import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, SystemProgram, TransactionMessage } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import type { AccountInfo, PerpsVenue } from "@opensquadron/contracts";
import { proposalPda, SQUADS_PROGRAM_ID, transactionPda } from "@opensquadron/squads";
import { createVenueRegistry } from "@opensquadron/venues";
import { createFixtureData, FIXTURE_OBSERVED_AT, FIXTURE_USDC } from "../data/fixture/data.ts";
import { createConfiguredLiveProvider } from "../data/live/index.ts";
import { context, LIVE_INDEX, LIVE_MULTISIG, LIVE_VAULT, testSource, TOKEN_ACCOUNT } from "../data/live/testsupport/source.ts";
import { applyPatch, defaultSettings, endpointPair } from "./settings.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out || "1";
}

function wireAccount(a: AccountInfo | null | undefined) {
  return a ? { owner: a.owner, lamports: Number(a.lamports), executable: a.executable, data: [a.dataB64, "base64"] } : null;
}

test("createStartupProvider never sends indexed listings to PublicNode and verifies accounts on both endpoints", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXTURE_OBSERVED_AT });
  const source = testSource();
  const seen: { host: string; method: string }[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/v1/market/prices")) {
      const data = createFixtureData();
      return Response.json({ SOL: data.prices.SOL, [FIXTURE_USDC]: data.prices[FIXTURE_USDC] });
    }
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    seen.push({ host: url.hostname, method: req.method });

    // Simulate PublicNode refusing indexed queries (HTTP 403 -32602).
    if (url.hostname === "solana-rpc.publicnode.com" && (req.method === "getProgramAccounts" || req.method === "getTokenAccountsByOwner")) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32602, message: "Indexed requests require a personal token." } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }

    if (req.method === "getMultipleAccounts") {
      const keys = req.params[0] as string[];
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: keys.map(k => wireAccount(source.store.get(k))) } });
    }
    if (req.method === "getProgramAccounts") {
      const program = req.params[0] as string;
      const filters = ((req.params[1] as { filters?: { dataSize?: number; memcmp?: { offset: number; bytes: string } }[] })?.filters ?? []).map(f =>
        f.memcmp ? { memcmp: { offset: f.memcmp.offset, bytesB58: f.memcmp.bytes } } : { dataSize: f.dataSize! });
      const rows = await source.rpc.getProgramAccounts(program, filters);
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: rows.map(a => ({ pubkey: a.address, account: wireAccount(a) })) } });
    }
    if (req.method === "getTokenAccountsByOwner") {
      const owner = req.params[0] as string;
      const programId = (req.params[1] as { programId: string }).programId;
      const list = owner === LIVE_VAULT && programId === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        ? [{ pubkey: TOKEN_ACCOUNT, account: wireAccount(source.store.get(TOKEN_ACCOUNT)) }]
        : [];
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: list } });
    }
    throw new Error(`Unexpected RPC method: ${req.method}`);
  };

  // Even if a user manually sets PublicNode as primary and /v1/rpc as secondary, listings stay off PublicNode.
  const swapped = applyPatch(defaultSettings({ serverUrl: "https://app.opensquadron.com" }), {
    rpcPrimary: "https://solana-rpc.publicnode.com",
    rpcSecondary: "https://app.opensquadron.com/v1/rpc",
  });
  assert.ok(swapped.ok);

  const venues = createVenueRegistry({ venues: [source.venue], readGateFile: async () => null });
  const provider = createConfiguredLiveProvider({
    pair: endpointPair(swapped.settings),
    serverUrl: swapped.settings.serverUrl,
    watching: LIVE_MULTISIG,
    venues,
    fetch: mockFetch,
  });

  const balances = await provider.read("useBalances", { multisig: LIVE_MULTISIG }, context());
  const usdc = balances.find(b => b.asset.mint === FIXTURE_USDC);
  assert.equal(usdc?.asset.symbol, "USDC");
  const overview = await provider.read("useOverview", { multisig: LIVE_MULTISIG }, context());
  assert.equal(overview.liquidReservesUsd, "9007199254.740993");

  assert.equal(
    seen.some(s => s.host === "solana-rpc.publicnode.com" && (s.method === "getProgramAccounts" || s.method === "getTokenAccountsByOwner")),
    false,
    "PublicNode must never receive indexed listing requests",
  );
  assert.ok(seen.some(s => s.host === "app.opensquadron.com" && s.method === "getProgramAccounts"));
  assert.ok(seen.some(s => s.host === "app.opensquadron.com" && s.method === "getTokenAccountsByOwner"));
  assert.ok(seen.some(s => s.host === "solana-rpc.publicnode.com" && s.method === "getMultipleAccounts"));
  assert.ok(seen.some(s => s.host === "app.opensquadron.com" && s.method === "getMultipleAccounts"));

  // The server still returns the recorded readings. Advancing the caller's clock
  // must invalidate the valuation without hiding the raw token amounts.
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await assert.rejects(provider.read("useOverview", { multisig: LIVE_MULTISIG }, context()), /Fresh prices/);
  const unpriced = await provider.read("useBalances", { multisig: LIVE_MULTISIG }, context());
  assert.equal(unpriced.find(b => b.asset.mint === FIXTURE_USDC)?.amount, usdc!.amount);
  assert.equal(unpriced.find(b => b.asset.mint === FIXTURE_USDC)?.valueUsd, undefined);
});

test("createStartupProvider supplies venueBalances, treasury and executionSignature from verified reads when a position is open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: FIXTURE_OBSERVED_AT });
  const source = testSource();
  const data = createFixtureData();
  const position = { ...data.positions.find(p => p.venue === "jupiter")!, owner: LIVE_VAULT };
  let feesKnown = true;
  const execSig = encodeBase58(new Uint8Array(64).fill(5));
  const newerSig = encodeBase58(new Uint8Array(64).fill(4));
  const propAddr = proposalPda(LIVE_MULTISIG, LIVE_INDEX);
  const txAddr = transactionPda(LIVE_MULTISIG, LIVE_INDEX);

  // Mark proposal executed on chain.
  const propAcc = source.store.get(propAddr)!;
  const [prop] = squads.accounts.Proposal.fromAccountInfo({ data: Buffer.from(propAcc.dataB64, "base64") } as never);
  const [executedBytes] = squads.accounts.Proposal.fromArgs({
    ...prop,
    status: { __kind: "Executed", timestamp: 1796385590n as never },
  }).serialize();
  source.store.set(propAddr, { ...propAcc, dataB64: executedBytes.toString("base64") });

  // A later transfer to the proposal address is part of its history, but cannot settle it.
  const member = prop.approved[0]!;
  const { instruction: execute } = await squads.instructions.vaultTransactionExecute({
    multisigPda: new PublicKey(LIVE_MULTISIG), transactionIndex: BigInt(LIVE_INDEX), member,
    programId: new PublicKey(SQUADS_PROGRAM_ID),
    connection: { async getAccountInfo(address: PublicKey) {
      assert.equal(address.toBase58(), txAddr);
      return { data: Buffer.from(source.store.get(txAddr)!.dataB64, "base64") };
    } } as never,
  });
  const transfer = SystemProgram.transfer({ fromPubkey: member, toPubkey: new PublicKey(propAddr), lamports: 1 });
  const history = [
    { signature: newerSig, slot: 101, blockTime: 1796385591, err: null, confirmationStatus: "confirmed" },
    { signature: execSig, slot: 100, blockTime: 1796385590, err: null, confirmationStatus: "confirmed" },
  ];
  let malformed: "order" | "signature" | undefined;
  const historyReads: { endpoint: string; key: string }[] = [];
  const seenSettlementSigs: string[] = [];

  const venue: PerpsVenue = {
    ...source.venue,
    async positions() {
      return [feesKnown ? { ...position, accruedFeesUsd: "0.20" } : position];
    },
    decode: () => ({
      kind: "perp.open",
      venue: "jupiter",
      market: "SOL",
      side: "short",
      sizeUsd: "11",
      limitPrice: "130",
      settle: "keeper",
      account: position.account,
    }),
    async settlement(_ctx, _ref, sig) {
      seenSettlementSigs.push(sig);
      return { state: "filled", fillSig: "6".repeat(64) };
    },
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/v1/market/prices")) {
      return Response.json({ SOL: data.prices.SOL, [FIXTURE_USDC]: data.prices[FIXTURE_USDC] });
    }
    const req = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    if (req.method === "getMultipleAccounts") {
      const keys = req.params[0] as string[];
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: keys.map(k => wireAccount(source.store.get(k))) } });
    }
    if (req.method === "getProgramAccounts") {
      const program = req.params[0] as string;
      const filters = ((req.params[1] as { filters?: { dataSize?: number; memcmp?: { offset: number; bytes: string } }[] })?.filters ?? []).map(f =>
        f.memcmp ? { memcmp: { offset: f.memcmp.offset, bytesB58: f.memcmp.bytes } } : { dataSize: f.dataSize! });
      const rows = await source.rpc.getProgramAccounts(program, filters);
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: rows.map(a => ({ pubkey: a.address, account: wireAccount(a) })) } });
    }
    if (req.method === "getTokenAccountsByOwner") {
      const owner = req.params[0] as string;
      const programId = (req.params[1] as { programId: string }).programId;
      const list = owner === LIVE_VAULT && programId === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        ? [{ pubkey: TOKEN_ACCOUNT, account: wireAccount(source.store.get(TOKEN_ACCOUNT)) }]
        : [];
      return Response.json({ jsonrpc: "2.0", id: req.id, result: { context: { slot: 100 }, value: list } });
    }
    if (req.method === "getSignaturesForAddress") {
      assert.deepEqual(req.params, [propAddr, { commitment: "confirmed", limit: 25 }]);
      historyReads.push({ endpoint: url.href, key: propAddr });
      return Response.json({ jsonrpc: "2.0", id: req.id, result: malformed === "order" ? [...history].reverse() : history });
    }
    if (req.method === "getTransaction") {
      const row = history.find(entry => entry.signature === req.params[0]);
      assert.ok(row);
      assert.deepEqual(req.params[1], { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 1 });
      historyReads.push({ endpoint: url.href, key: row.signature });
      const isExec = row.signature === execSig;
      const message = new TransactionMessage({
        payerKey: member, recentBlockhash: PublicKey.default.toBase58(), instructions: [isExec ? execute : transfer],
      }).compileToLegacyMessage();
      return Response.json({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          slot: row.slot, blockTime: row.blockTime, version: "legacy",
          meta: { err: null, innerInstructions: isExec ? null : [] },
          transaction: {
            signatures: [malformed === "signature" && isExec ? newerSig : row.signature],
            message: {
              header: message.header, recentBlockhash: message.recentBlockhash,
              accountKeys: message.accountKeys.map(key => key.toBase58()), instructions: message.instructions,
            },
          },
        },
      });
    }
    throw new Error(`Unexpected RPC method: ${req.method}`);
  };

  const hosted = defaultSettings({ serverUrl: "https://app.opensquadron.com" });
  const provider = createConfiguredLiveProvider({
    pair: endpointPair(hosted),
    serverUrl: hosted.serverUrl,
    watching: LIVE_MULTISIG,
    venues: createVenueRegistry({ venues: [venue], readGateFile: async () => null }),
    fetch: mockFetch,
  });

  // Overview and risk must succeed once a position is open (no UNAVAILABLE for missing venueBalances/treasury).
  const overview = await provider.read("useOverview", { multisig: LIVE_MULTISIG }, context());
  const risk = await provider.read("useRisk", { multisig: LIVE_MULTISIG }, context());
  // $250 of collateral plus $15.05 PnL less $0.20 of accrued fees.
  assert.equal(risk.heldAtVenuesUsd, "264.85");
  assert.equal(overview.liquidReservesUsd, "9007199254.740993");
  assert.ok(overview.balances.some(b => b.holder === "jupiter" && b.valueUsd === "264.85"));
  assert.equal(risk.stress.length, 4);

  // Settlement must discover the execute signature from two-endpoint verified history and resolve filled.
  const settlement = await provider.read("useSettlement", { multisig: LIVE_MULTISIG, index: LIVE_INDEX }, context());
  const pair = endpointPair(hosted);
  assert.ok(pair.ok);
  assert.equal(historyReads.length, 6);
  for (const endpoint of pair.pair) {
    assert.deepEqual(historyReads.filter(r => r.endpoint === new URL(endpoint).href).map(r => r.key), [propAddr, newerSig, execSig]);
  }
  assert.deepEqual(seenSettlementSigs, [execSig]);
  assert.deepEqual(settlement, { state: "filled", fillSig: "6".repeat(64) });

  feesKnown = false;
  await assert.rejects(provider.read("useOverview", { multisig: LIVE_MULTISIG }, context()), /Net venue equity is unavailable/);
  await assert.rejects(provider.read("useRisk", { multisig: LIVE_MULTISIG }, context()), /Net venue equity is unavailable/);

  const checkAgain = () => provider.read("useSettlement", { multisig: LIVE_MULTISIG, index: LIVE_INDEX }, context());
  malformed = "order";
  await assert.rejects(checkAgain(), /Invalid signature history order/);
  malformed = "signature";
  await assert.rejects(checkAgain(), /History transaction signature mismatch/);
  assert.deepEqual(seenSettlementSigs, [execSig]);
});
