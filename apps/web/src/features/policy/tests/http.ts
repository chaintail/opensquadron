/** Local-only HTTP contract for the isolated browser harness. No request escapes this function. */
import type { SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { checkPolicy, preparePolicy, verifyMessageSignature } from "@opensquadron/policy";
import { SQUADS_PROGRAM_ID } from "@opensquadron/txcheck";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { multisigAccountData } from "../../send/dev/bank.ts";
import { signedPolicy } from "../model.ts";
import type { Signature } from "../protocol.ts";

const STORE = "s23.local-policy.tests";
type Local = { active: Policy | null; extra: Signature[]; pending: Policy | null; at: number };
type Key = { address: string; sign(message: Uint8Array): Promise<Uint8Array> };
type Options = {
  snapshot: SquadronSnapshot;
  state: string;
  body: PolicyBody;
  author: Key;
  second: Key;
  actor: Key;
  query: URLSearchParams;
};

export async function installHost({ snapshot, state, body, author, second, actor, query }: Options) {
  const { multisig, threshold } = snapshot;
  const path = "/v1/squadrons/" + multisig;
  const primary = "https://alpha.example", secondary = "https://beta.test";
  const server = state === "custom" ? "http://localhost:59644" : state === "mixed" ? "https://custom.example" : state === "unset" ? "" : location.origin;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    version: 1, network: "mainnet-beta", serverUrl: server, rpcPrimary: primary, rpcSecondary: secondary,
    explorer: "solscan",
  }));

  const sign = async (input: PolicyBody, key: Key) => {
    const { hash, message } = await preparePolicy(multisig, input);
    return signedPolicy(input, hash, key.address, await key.sign(new TextEncoder().encode(message)));
  };
  if (query.get("keep") !== "1") localStorage.removeItem("opensquadron.policy.reference.v1.mainnet-beta." + multisig);
  const previous = query.get("keep") === "1" ? localStorage.getItem(STORE) : null;
  const db: Local = previous ? JSON.parse(previous) : {
    active: null, extra: [], pending: null, at: Date.now() - 10_000,
  };
  if (!previous && state !== "empty") {
    db.active = await sign(body, author);
    const { signedBy, sig, hash } = await sign(body, second);
    db.extra = threshold === 1 ? [] : [{ signedBy, sig, hash }];
    const checked = await checkPolicy(db.active, {
      multisig, snapshot, coSignatures: db.extra.map(({ signedBy, sig }) => ({ signedBy, sig })), requireThreshold: true,
    });
    if (!checked.ok) throw new Error("Invalid offline seed");
    if (["pending", "unverified", "expired", "duplicate", "tampered", "pending-version"].includes(state)) {
      db.pending = await sign({ ...body, version: state === "pending-version" ? 5 : 4, maxSingleAssetPct: 85 }, author);
      if (state === "tampered") db.pending.maxSingleAssetPct = 100;
    }
  }
  const save = () => localStorage.setItem(STORE, JSON.stringify(db));
  save();

  const counters = { reads: 0, sessionRequests: 0, publicAuth: 0, signedLogins: 0, policyPrompts: 0, memberships: 0,
    puts: 0, posts: 0, runReads: 0, violations: 0, payloadKeys: [] as string[], lastMessage: "", lastHash: "" };
  const token = "Z".repeat(43);
  let signedIn = false;
  let fault = "";
  let suspend: (() => void) | undefined;
  const invalid = () => {
    counters.violations++;
    throw new Error("Blocked an unexpected offline request");
  };
  const fail = (status: number, code: string) => Response.json({ error: { code } }, { status });
  const approval = (p: Policy, extra: string[]) => {
    const signers = [p.signedBy, ...extra];
    return {
      state: signers.length >= threshold ? "approved" : "waitingForSignatures", version: p.version,
      policyHash: p.hash, threshold, signers, validSignatures: signers.length,
      remainingSignatures: Math.max(0, threshold - signers.length), message: "Local signature count.",
    };
  };
  const pending = (p: Policy) => {
    const { hash: policyHash, signedBy, version } = p;
    const summary = state === "unverified"
      ? { state: "unverified", policyHash, version, message: "No pair." }
      : approval(p, state === "duplicate" ? [signedBy] : []);
    return { ...summary, signedBy, storedAt: db.at, expiresAt: db.at + (state === "expired" ? 1 : 3_600_000) };
  };

  function rpc(endpoint: string, request: { id: string; method: string; params: unknown[] }) {
    const { id, method, params } = request;
    if (method === "getGenesisHash") return {
      id, jsonrpc: "2.0", result: fault === "genesis" && endpoint === secondary ? GENESIS_HASH.devnet : GENESIS_HASH["mainnet-beta"],
    };
    if (method !== "getMultipleAccounts" || JSON.stringify(params[0]) !== JSON.stringify([multisig])) return invalid();
    counters.memberships++;
    const changed = fault === "membership" || fault === "mismatch" && endpoint === secondary;
    const account = multisigAccountData({
      createKey: snapshot.createKey, threshold, timeLock: snapshot.timeLockSec + (changed ? 1 : 0),
      transactionIndex: BigInt(snapshot.transactionIndex), staleIndex: BigInt(snapshot.staleTransactionIndex),
      rentCollector: snapshot.rentCollector,
      members: snapshot.members.map(m => ({ key: m.key, mask: (m.initiate ? 1 : 0) | (m.vote ? 2 : 0) | (m.execute ? 4 : 0) })),
    });
    return {
      id, jsonrpc: "2.0", result: {
        context: { slot: snapshot.slot + 100 }, value: [{
          owner: SQUADS_PROGRAM_ID, lamports: 1000000, executable: false, rentEpoch: 50, space: account.byteLength,
          data: [btoa(String.fromCharCode(...account)), "base64"],
        }],
      },
    };
  }

  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), location.origin);
    const method = init?.method ?? "GET", data = init?.body ? JSON.parse(String(init.body)) : null;
    const auth = new Headers(init?.headers).get("authorization");
    if (url.origin === primary || url.origin === secondary) {
      if (auth || method !== "POST") return invalid();
      return Response.json(Array.isArray(data) ? data.map(call => rpc(url.origin, call)) : rpc(url.origin, data));
    }
    if (url.origin !== server || init?.credentials !== "omit" || init.redirect !== "error" ||
        init.cache !== "no-store" || init.referrerPolicy !== "no-referrer") return invalid();
    if (url.pathname === "/v1/session" && method === "POST") {
      counters.sessionRequests++;
      if (auth || data.address !== actor.address || !data.message.startsWith(location.host + " wants you to sign in") ||
        !data.message.includes("URI: " + location.origin + "/") || !(await verifyMessageSignature(data.address, data.message, data.signature))) return invalid();
      signedIn = true;
      return Response.json({ token, address: actor.address, expiresAt: Date.now() + 5 * 60_000 });
    }
    if (!url.pathname.startsWith(path + "/")) return invalid();
    const route = url.pathname.slice(path.length);
    if (method === "GET" && route !== "/agent/runs/r1") {
      counters.reads++;
      if (auth) counters.publicAuth++;
      if (state === "unavailable") return fail(404, "AGENT_NOT_OFFERED");
      if (fault === "failed") return fail(503, "UNAVAILABLE");
      if (route === "/policy") return db.active ? Response.json(db.active) : fail(404, "POLICY_NOT_FOUND");
      if (route === "/policy/pending") return db.pending
        ? Response.json({ policy: db.pending, approval: pending(db.pending) }) : fail(404, "PENDING_POLICY_NOT_FOUND");
      if (route === "/agent") {
        if (state === "no-agent") return fail(404, "AGENT_NOT_FOUND");
        return Response.json({
          multisig, key: snapshot.members.find(m => m.kind === "agent")!.key, label: "Local observer", state: "active",
          duties: ["watch"], mode: "rule", provider: "none", proposalsCreated: 0, rentLamports: "0", createdAt: db.at,
          ...(state === "agentold" || state === "agentcurrent" ? { lastRunId: "r1" } : {}),
          policyApproval: db.active ? approval(db.active, db.extra.map(s => s.signedBy))
            : db.pending ? approval(db.pending, []) : { state: "noPolicy" },
          pendingPolicyApproval: db.pending && state !== "unverified" ? pending(db.pending) : null,
          policySummary: {
            activeVersion: db.active?.version ?? null, activePolicyHash: db.active?.hash ?? null,
            pendingVersion: db.pending?.version ?? null, pendingPolicyHash: db.pending?.hash ?? null,
            pendingRemainingSignatures: db.pending ? threshold - 1 : null,
            pendingValidSignatures: db.pending ? 1 : null, pendingThreshold: db.pending ? threshold : null,
            pendingMessage: db.pending ? "Awaiting signatures." : null,
          },
        });
      }
      return invalid();
    }
    if (!signedIn || auth !== "Bearer " + token) return invalid();
    if (method === "GET" && route === "/agent/runs/r1") {
      counters.runReads++;
      return Response.json({
        runId: "r1", multisig, trigger: "schedule", at: db.at, policyHash: state === "agentold" ? "e".repeat(64) : db.active?.hash,
        inputsHash: "a".repeat(64), inputs: [], evaluations: [], options: [], status: "advised",
      });
    }
    if (data.signedBy !== actor.address) return invalid();
    counters.payloadKeys = Object.keys(data).sort();
    counters.lastHash = data.hash;
    if (method === "PUT" && route === "/policy") {
      counters.puts++;
      const checked = await checkPolicy(data, { multisig, snapshot, previous: db.active });
      if (!checked.ok || db.pending) return invalid();
      if (fault === "conflict") return fail(409, "VERSION_NOT_CONSECUTIVE");
      if (fault === "refused") return fail(401, "NO_SESSION");
      if (fault === "server") return fail(503, "SERVER_ERROR");
      if (threshold === 1) { db.active = data; db.extra = []; }
      else { db.pending = data; db.at = Date.now(); }
      save();
      return Response.json(fault === "echo" ? { ...data, maxSingleAssetPct: 99 } : data);
    }
    if (method === "POST" && route === "/policy/signatures" && db.pending) {
      counters.posts++;
      if (db.pending.hash !== data.hash || counters.payloadKeys.join() !== "hash,sig,signedBy") return invalid();
      const checked = await checkPolicy(db.pending, {
        multisig, snapshot, previous: db.active, requireThreshold: true, coSignatures: [{ signedBy: data.signedBy, sig: data.sig }],
      });
      if (!checked.ok) return invalid();
      db.active = db.pending;
      db.extra = [data];
      db.pending = null;
      save();
      return Response.json(approval(db.active, [data.signedBy]), { status: 201 });
    }
    return invalid();
  };

  return {
    counters,
    setFault(value: string) { fault = value; },
    release() { suspend?.(); },
    async replace() {
      db.pending = await sign({ ...body, version: 4, maxSingleAssetPct: 92 }, author);
      db.at = Date.now();
    },
    async sign(message: Uint8Array) {
      const text = new TextDecoder().decode(message);
      if (text.includes("wants you to sign in")) {
        counters.signedLogins++;
        if (query.has("decline-login")) throw new Error("Login declined");
      } else {
        counters.policyPrompts++;
        counters.lastMessage = text;
        if (query.has("refuse")) throw new Error("Policy declined");
        if (fault === "hold") await new Promise<void>(resolve => { suspend = resolve; });
        if (fault === "forged") return new Uint8Array(64);
      }
      return actor.sign(message);
    },
  };
}
