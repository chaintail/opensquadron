/**
 * Dual-endpoint Solana JSON-RPC 2.0 server backed by `@opensquadron/testkit` (LiteSVM 1.6.3 with
 * the dumped mainnet Squads v4 program binary and mainnet feature set).
 *
 * Exposes TWO independent loopback RPC servers (`http://127.0.0.1:<portA>` and
 * `http://localhost:<portB>`), satisfying both `apps/web/src/app/settings.ts` and
 * `@opensquadron/solana` `readVerified` independent-domain checks. Supports tampering on the
 * secondary endpoint to prove mismatch fail-closed behaviour.
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import * as multisig from "@sqds/multisig";
import {
  SQUADS,
  advance,
  createVaultTransaction,
  makeSvm,
  propose,
  requireSuccess,
  setupMultisig,
  systemTransferData,
} from "@opensquadron/testkit";
import type { Svm, TestMultisig } from "@opensquadron/testkit";
import { encodeBase58 } from "../support/wallet.ts";
import type { LocalHistory } from "./localHistory.ts";

interface SignatureRecord {
  slot: number;
  err: unknown;
  confirmationStatus: "confirmed" | "finalized";
}

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown[];
}

export interface RehearsalChainFixture {
  readonly svm: Svm;
  readonly squad: TestMultisig;
  readonly voter1: Keypair;
  readonly voter2: Keypair;
  readonly agent: Keypair;
  readonly recipient: PublicKey;
  readonly proposalIndex: string;
  readonly multisig: string;
  readonly vault: string;
  readonly endpoints: readonly [string, string];
  readonly requestCounts: { primary: number; secondary: number };
  setSecondaryTamper(address: string | null): void;
  advanceClock(opts: { slots?: bigint; secs?: bigint }): void;
  close(): Promise<void>;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58(s: string): Buffer {
  let n = 0n;
  for (const ch of s) {
    const i = BASE58_ALPHABET.indexOf(ch);
    if (i < 0) throw new Error(`Invalid base58: ${s}`);
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch === "1") out.push(0);
    else break;
  }
  return Buffer.from(out.reverse());
}

function wireAccount(svm: Svm, pubkeyStr: string, tamper: boolean): Record<string, unknown> | null {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(pubkeyStr);
  } catch {
    return null;
  }
  const account = svm.getAccount(pubkey);
  if (!account) return null;
  const data = tamper ? Buffer.from(account.data.map((b, i) => (i === account.data.length - 1 ? b ^ 0xff : b))) : account.data;
  return {
    data: [data.toString("base64"), "base64"],
    executable: account.executable,
    lamports: Number(account.lamports),
    owner: account.owner.toBase58(),
    rentEpoch: 0,
    space: data.length,
  };
}

function matchesFilters(data: Uint8Array, filters: unknown[] | undefined): boolean {
  if (!filters || filters.length === 0) return true;
  const buf = Buffer.from(data);
  for (const filter of filters) {
    if (!filter || typeof filter !== "object") continue;
    const f = filter as { dataSize?: number; memcmp?: { offset: number; bytes: string; encoding?: string } };
    if (typeof f.dataSize === "number" && buf.length !== f.dataSize) return false;
    if (f.memcmp) {
      const needle = f.memcmp.encoding === "base64" ? Buffer.from(f.memcmp.bytes, "base64") : decodeBase58(f.memcmp.bytes);
      const slice = buf.subarray(f.memcmp.offset, f.memcmp.offset + needle.length);
      if (slice.length !== needle.length || !slice.equals(needle)) return false;
    }
  }
  return true;
}

function isVersionedWire(bytes: Uint8Array): boolean {
  let offset = 0;
  let numSigs = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[offset++] ?? 0;
    numSigs |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  const headerByte = bytes[offset + numSigs * 64] ?? 0;
  return (headerByte & 0x80) !== 0;
}

function parseBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new Error("RPC body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(JSON.stringify(body));
}

function listenServer(server: Server, host: string): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error(`Server did not bind a TCP port on ${host}`));
        return;
      }
      resolvePort(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => {
    if (!server.listening) {
      resolveClose();
      return;
    }
    server.close((err) => (err ? reject(err) : resolveClose()));
  });
}

/**
 * Starts a fresh local LiteSVM chain seeded with a rehearsal-topology Squads v4 multisig
 * (2 voters + 1 Initiate-only agent, threshold 2, timeLock 60 s, vault funded with 0.5 SOL,
 * active vault transfer proposal #1) served over two independent loopback HTTP RPC endpoints.
 */
export async function startRehearsalChain(history?: LocalHistory): Promise<RehearsalChainFixture> {
  const svm = makeSvm();
  const voter1 = Keypair.generate();
  const voter2 = Keypair.generate();
  const agent = Keypair.generate();
  const recipient = Keypair.generate().publicKey;

  svm.airdrop(voter1.publicKey, 1_000_000_000n);
  svm.airdrop(voter2.publicKey, 1_000_000_000n);
  svm.airdrop(agent.publicKey, 100_000_000n);

  // Match proof/rig.json rehearsal squadron topology: 2 full voters, 1 Initiate-only agent, threshold 2, timeLock 60 s.
  const squad = setupMultisig(svm, {
    member: voter1,
    threshold: 2,
    timeLock: 60,
    members: [
      { key: voter1.publicKey, permissions: multisig.types.Permissions.all() },
      { key: voter2.publicKey, permissions: multisig.types.Permissions.all() },
      { key: agent.publicKey, permissions: multisig.types.Permissions.fromPermissions([multisig.types.Permission.Initiate]) },
    ],
  });
  svm.airdrop(squad.vaultPda, 500_000_000n);

  const transferIx = new TransactionInstruction({
    programId: SystemProgram.programId,
    data: systemTransferData(10_000_000n),
    keys: [
      { pubkey: squad.vaultPda, isSigner: true, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: true },
    ],
  });
  const created = createVaultTransaction(svm, squad, [transferIx], { memo: "Rehearsal approve check" });
  requireSuccess(propose(svm, squad, created.idx));

  const signatures = new Map<string, SignatureRecord>();
  const requestCounts = { primary: 0, secondary: 0 };
  let tamperAddress: string | null = null;

  const handleCall = (req: RpcRequest, isSecondary: boolean): Record<string, unknown> => {
    const id = req.id ?? null;
    const method = req.method ?? "";
    const params = Array.isArray(req.params) ? req.params : [];
    const slot = Number(svm.getClock().slot);
    // Model one skipped slot before this snapshot, then one block for each slot we advance.
    // Block heights equal to slots are rejected by the app's plausibility check.
    const blockHeight = slot - 1;

    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

    try {
      switch (method) {
        case "getAccountInfo": {
          const key = String(params[0] ?? "");
          const tamper = isSecondary && tamperAddress !== null && (tamperAddress === "*" || tamperAddress === key);
          return ok({ context: { slot }, value: wireAccount(svm, key, tamper) });
        }
        case "getMultipleAccounts": {
          const keys = Array.isArray(params[0]) ? params[0].map(String) : [];
          const value = keys.map((key) => {
            const tamper = isSecondary && tamperAddress !== null && (tamperAddress === "*" || tamperAddress === key);
            return wireAccount(svm, key, tamper);
          });
          return ok({ context: { slot }, value });
        }
        case "getProgramAccounts": {
          const programId = new PublicKey(String(params[0] ?? SQUADS.program.toBase58()));
          const cfg = (params[1] ?? {}) as { withContext?: boolean; filters?: unknown[] };
          const all = svm.inner.getProgramAccounts(programId.toBytes());
          const rows = all
            .filter((entry) => {
              const acc = entry.account();
              return acc.lamports() > 0n && matchesFilters(acc.data(), cfg.filters);
            })
            .map((entry) => {
              const pubkey = new PublicKey(entry.address).toBase58();
              const tamper = isSecondary && tamperAddress !== null && (tamperAddress === "*" || tamperAddress === pubkey);
              return { pubkey, account: wireAccount(svm, pubkey, tamper) };
            });
          return ok(cfg.withContext ? { context: { slot }, value: rows } : rows);
        }
        case "getGenesisHash":
          // Local chain fixture uses Mainnet semantics. The app must still ask both providers.
          return ok("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
        case "getLatestBlockhash": {
          return ok({
            context: { slot },
            value: {
              blockhash: svm.latestBlockhash(),
              lastValidBlockHeight: blockHeight + 150,
            },
          });
        }
        // Both providers must corroborate height before a live send can reach the wallet.
        case "getEpochInfo": {
          const slotsInEpoch = 432_000;
          return ok({
            absoluteSlot: slot,
            blockHeight,
            epoch: Math.floor(slot / slotsInEpoch),
            slotIndex: slot % slotsInEpoch,
            slotsInEpoch,
          });
        }
        case "getSlot":
          return ok(slot);
        case "getBlockHeight": {
          return ok(blockHeight);
        }
        case "getBalance": {
          const key = new PublicKey(String(params[0] ?? ""));
          const bal = svm.getAccount(key)?.lamports ?? 0n;
          return ok({ context: { slot }, value: Number(bal) });
        }
        case "getTokenAccountsByOwner": {
          const keys = history?.tokenAccounts(svm, params) ?? [];
          return ok({ context: { slot }, value: keys.map(pubkey => ({ pubkey, account: wireAccount(svm, pubkey, false) })) });
        }
        case "getTransaction":
        case "getSignaturesForAddress":
          if (!history) return err(-32601, `Method not found: ${method}`);
          return ok(history.read(method, params, isSecondary));
        case "getRecentPrioritizationFees": {
          return ok([{ slot, prioritizationFee: 0 }]);
        }
        case "simulateTransaction": {
          const txB64 = String(params[0] ?? "");
          const cfg = (params[1] ?? {}) as { accounts?: { addresses?: string[] }; sigVerify?: boolean };
          const raw = Buffer.from(txB64, "base64");
          const prevSigVerify = svm.inner.getSigverify();
          if (cfg.sigVerify === false) svm.inner.setSigverify(false);
          try {
            const sim = isVersionedWire(raw)
              ? svm.inner.simulateVersionedTransaction(raw)
              : svm.inner.simulateLegacyTransaction(raw);
            if ("err" in sim) {
              const meta = sim.meta();
              return ok({
                context: { slot },
                value: {
                  err: { InstructionError: [0, sim.toString()] },
                  logs: meta.logs(),
                  unitsConsumed: Number(meta.computeUnitsConsumed()),
                },
              });
            }
            const meta = sim.meta();
            const postMap = new Map(sim.postAccounts().map((entry) => [new PublicKey(entry.address).toBase58(), entry.account()]));
            const requested = cfg.accounts?.addresses;
            const accounts = requested
              ? requested.map((addr) => {
                  const post = postMap.get(addr);
                  if (!post || post.lamports() === 0n) return wireAccount(svm, addr, false);
                  const data = Buffer.from(post.data());
                  return {
                    data: [data.toString("base64"), "base64"],
                    executable: post.executable(),
                    lamports: Number(post.lamports()),
                    owner: new PublicKey(post.owner()).toBase58(),
                    rentEpoch: 0,
                    space: data.length,
                  };
                })
              : undefined;
            return ok({
              context: { slot },
              value: {
                err: null,
                logs: meta.logs(),
                unitsConsumed: Number(meta.computeUnitsConsumed()),
                ...(accounts ? { accounts } : {}),
              },
            });
          } finally {
            svm.inner.setSigverify(prevSigVerify);
          }
        }
        case "sendTransaction": {
          const txB64 = String(params[0] ?? "");
          const raw = Buffer.from(txB64, "base64");
          const tx = VersionedTransaction.deserialize(raw);
          const sigBytes = tx.signatures[0];
          if (!sigBytes || sigBytes.every((b) => b === 0)) {
            return err(-32002, "Transaction missing fee payer signature");
          }
          const signature = encodeBase58(sigBytes);
          const landed = history?.before(svm, tx);
          const result = isVersionedWire(raw)
            ? svm.inner.sendVersionedTransaction(raw)
            : svm.inner.sendLegacyTransaction(raw);
          if ("err" in result) {
            return err(-32002, `Transaction simulation failed: ${result.toString()}`);
          }
          landed?.(result);
          const landedSlot = Number(svm.getClock().slot);
          signatures.set(signature, { slot: landedSlot, err: null, confirmationStatus: "finalized" });
          advance(svm, { slots: 1n, secs: 1n });
          return ok(signature);
        }
        case "getSignatureStatuses": {
          const list = Array.isArray(params[0]) ? params[0].map(String) : [];
          const value = list.map((sig) => {
            const rec = signatures.get(sig);
            if (!rec) return null;
            return {
              slot: rec.slot,
              confirmations: null,
              err: rec.err,
              confirmationStatus: rec.confirmationStatus,
            };
          });
          return ok({ context: { slot }, value });
        }
        default:
          return err(-32601, `Method not found: ${method}`);
      }
    } catch (e) {
      return err(-32603, e instanceof Error ? e.message : String(e));
    }
  };

  const makeHandler = (isSecondary: boolean) => (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      res.end();
      return;
    }
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "POST required" });
      return;
    }
    void parseBody(req)
      .then((raw) => {
        if (isSecondary) requestCounts.secondary += 1;
        else requestCounts.primary += 1;
        const parsed = JSON.parse(raw) as RpcRequest | RpcRequest[];
        if (Array.isArray(parsed)) {
          respondJson(res, 200, parsed.map((item) => handleCall(item, isSecondary)));
        } else {
          respondJson(res, 200, handleCall(parsed, isSecondary));
        }
      })
      .catch((e) => {
        respondJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: e instanceof Error ? e.message : String(e) } });
      });
  };

  const primaryServer = createServer(makeHandler(false));
  const secondaryServer = createServer(makeHandler(true));
  const primaryPort = await listenServer(primaryServer, "127.0.0.1");
  const secondaryPort = await listenServer(secondaryServer, "localhost");

  // Two distinct loopback hostnames (`127.0.0.1` vs `localhost`) satisfy independent-domain verification.
  const endpoints: readonly [string, string] = [
    `http://127.0.0.1:${primaryPort}`,
    `http://localhost:${secondaryPort}`,
  ];

  return {
    svm,
    squad,
    voter1,
    voter2,
    agent,
    recipient,
    proposalIndex: created.idx.toString(),
    multisig: squad.multisigPda.toBase58(),
    vault: squad.vaultPda.toBase58(),
    endpoints,
    requestCounts,
    setSecondaryTamper(address: string | null) {
      tamperAddress = address;
    },
    advanceClock(opts: { slots?: bigint; secs?: bigint }) {
      advance(svm, opts);
    },
    async close() {
      await Promise.all([closeServer(primaryServer), closeServer(secondaryServer)]);
    },
  };
}
