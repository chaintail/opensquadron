/**
 * Dual-endpoint loopback Solana JSON-RPC 2.0 server backed by `@opensquadron/testkit` (LiteSVM).
 *
 * Binds TWO independent loopback origins (`http://127.0.0.1:<portA>` and `http://localhost:<portB>`),
 * satisfying `@opensquadron/solana` `checkEndpointPair` / `readVerified` independent-domain checks
 * without making any non-loopback network call.
 */
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { SQUADS, advance } from "@opensquadron/testkit";
import type { Svm } from "@opensquadron/testkit";
import { decodeBase58, encodeBase58 } from "../base58.ts";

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

export interface SentTransactionRecord {
  signature: string;
  txB64: string;
  slot: number;
}

export interface LoopbackLiteSvmRpcOptions {
  /**
   * Optional async hook invoked inside the `sendTransaction` handler AFTER the transaction
   * has landed on LiteSVM and BEFORE the HTTP response is sent back to the caller.
   * Return `"abort"` to destroy the client socket without sending a JSON-RPC reply (e.g. after SIGKILL).
   */
  onSendTransactionLanded?: (record: SentTransactionRecord) => void | "abort" | Promise<void | "abort">;
}

export interface LoopbackLiteSvmRpc {
  readonly svm: Svm;
  readonly primaryUrl: string;
  readonly secondaryUrl: string;
  readonly endpoints: readonly [string, string];
  readonly sent: SentTransactionRecord[];
  readonly requestCounts: { primary: number; secondary: number };
  setOnSendTransactionLanded(hook: LoopbackLiteSvmRpcOptions["onSendTransactionLanded"]): void;
  close(): Promise<void>;
}

function wireAccount(svm: Svm, pubkeyStr: string): Record<string, unknown> | null {
  let pubkey: PublicKey;
  try {
    pubkey = new PublicKey(pubkeyStr);
  } catch {
    return null;
  }
  const account = svm.getAccount(pubkey);
  if (!account) return null;
  return {
    data: [account.data.toString("base64"), "base64"],
    executable: account.executable,
    lamports: Number(account.lamports),
    owner: account.owner.toBase58(),
    rentEpoch: 0,
    space: account.data.length,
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
      const needle = f.memcmp.encoding === "base64"
        ? Buffer.from(f.memcmp.bytes, "base64")
        : decodeBase58(f.memcmp.bytes);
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
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json" });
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
    server.closeAllConnections();
  });
}

/**
 * Starts two independent loopback HTTP JSON-RPC servers (`127.0.0.1` and `localhost`) backed by `svm`.
 */
export async function startLoopbackLiteSvmRpc(
  svm: Svm,
  options: LoopbackLiteSvmRpcOptions = {},
): Promise<LoopbackLiteSvmRpc> {
  if (svm.getClock().slot < 10n) {
    advance(svm, { slots: 10n, secs: 10n });
  }
  const signatures = new Map<string, SignatureRecord>();
  const sent: SentTransactionRecord[] = [];
  const requestCounts = { primary: 0, secondary: 0 };
  let sendHook = options.onSendTransactionLanded;

  const handleCall = async (req: RpcRequest): Promise<{ body: Record<string, unknown>; abort?: boolean }> => {
    const id = req.id ?? null;
    const method = req.method ?? "";
    const params = Array.isArray(req.params) ? req.params : [];
    const slot = Number(svm.getClock().slot);
    const blockHeight = Math.max(0, slot - 1);

    const ok = (result: unknown) => ({ body: { jsonrpc: "2.0", id, result } });
    const err = (code: number, message: string) => ({ body: { jsonrpc: "2.0", id, error: { code, message } } });

    try {
      switch (method) {
        case "getAccountInfo": {
          const key = String(params[0] ?? "");
          return ok({ context: { slot }, value: wireAccount(svm, key) });
        }
        case "getMultipleAccounts": {
          const keys = Array.isArray(params[0]) ? params[0].map(String) : [];
          return ok({ context: { slot }, value: keys.map((key) => wireAccount(svm, key)) });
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
              return { pubkey, account: wireAccount(svm, pubkey) };
            });
          return ok(cfg.withContext ? { context: { slot }, value: rows } : rows);
        }
        case "getGenesisHash":
          return ok("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
        case "getLatestBlockhash":
          return ok({
            context: { slot },
            value: {
              blockhash: svm.latestBlockhash(),
              lastValidBlockHeight: blockHeight + 150,
            },
          });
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
        case "getBlockHeight":
          return ok(blockHeight);
        case "getBalance": {
          const key = new PublicKey(String(params[0] ?? ""));
          const bal = svm.getAccount(key)?.lamports ?? 0n;
          return ok({ context: { slot }, value: Number(bal) });
        }
        case "getTokenAccountsByOwner":
          return ok({ context: { slot }, value: [] });
        case "getRecentPrioritizationFees":
          return ok([{ slot, prioritizationFee: 0 }]);
        case "getSignaturesForAddress":
          return ok([]);
        case "getTransaction":
          return ok(null);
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
            const postMap = new Map(
              sim.postAccounts().map((entry) => [new PublicKey(entry.address).toBase58(), entry.account()]),
            );
            const requested = cfg.accounts?.addresses;
            const accounts = requested
              ? requested.map((addr) => {
                  const post = postMap.get(addr);
                  if (!post || post.lamports() === 0n) return wireAccount(svm, addr);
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
                unitsConsumed: Math.max(1, Number(meta.computeUnitsConsumed())),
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
          const result = isVersionedWire(raw)
            ? svm.inner.sendVersionedTransaction(raw)
            : svm.inner.sendLegacyTransaction(raw);
          if ("err" in result) {
            return err(-32002, `Transaction simulation failed: ${result.toString()}`);
          }
          const landedSlot = Number(svm.getClock().slot);
          const record: SentTransactionRecord = { signature, txB64, slot: landedSlot };
          sent.push(record);
          signatures.set(signature, { slot: landedSlot, err: null, confirmationStatus: "finalized" });
          advance(svm, { slots: 1n, secs: 1n });
          if (sendHook) {
            const action = await sendHook(record);
            if (action === "abort") {
              return { body: { jsonrpc: "2.0", id, result: signature }, abort: true };
            }
          }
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
    if (req.method !== "POST") {
      respondJson(res, 405, { error: "POST required" });
      return;
    }
    void parseBody(req)
      .then(async (raw) => {
        if (isSecondary) requestCounts.secondary += 1;
        else requestCounts.primary += 1;
        const parsed = JSON.parse(raw) as RpcRequest | RpcRequest[];
        if (Array.isArray(parsed)) {
          const results = await Promise.all(parsed.map((item) => handleCall(item)));
          if (results.some((r) => r.abort)) {
            res.socket?.destroy();
            return;
          }
          respondJson(res, 200, results.map((r) => r.body));
        } else {
          const reply = await handleCall(parsed);
          if (reply.abort) {
            res.socket?.destroy();
            return;
          }
          respondJson(res, 200, reply.body);
        }
      })
      .catch((e) => {
        respondJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: e instanceof Error ? e.message : String(e) },
        });
      });
  };

  const primaryServer = createServer(makeHandler(false));
  const secondaryServer = createServer(makeHandler(true));
  const primaryPort = await listenServer(primaryServer, "127.0.0.1");
  const secondaryPort = await listenServer(secondaryServer, "localhost");

  const primaryUrl = `http://127.0.0.1:${primaryPort}/`;
  const secondaryUrl = `http://localhost:${secondaryPort}/`;

  return {
    svm,
    primaryUrl,
    secondaryUrl,
    endpoints: [primaryUrl, secondaryUrl] as const,
    sent,
    requestCounts,
    setOnSendTransactionLanded(hook) {
      sendHook = hook;
    },
    async close() {
      await Promise.all([closeServer(primaryServer), closeServer(secondaryServer)]);
    },
  };
}
