import { SigSchema } from "@opensquadron/contracts";
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import { canonicalJson } from "@opensquadron/policy";
import { isAddress } from "../../app/address.ts";
import { normalizeOrigin } from "../../app/settings.ts";
import type { MemberFetch } from "../connect/memberSession.ts";
import { PolicyProblem, PolicyUnavailable } from "./client.ts";
import type { PolicyHost } from "./client.ts";
import { parseAgent, parseApproval, parsePending, parsePolicy, requireValid } from "./protocol.ts";

const MAX_BYTES = 256 * 1024;

async function payload(response: Response): Promise<unknown> {
  requireValid(Number(response.headers.get("content-length")) <= MAX_BYTES);
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      requireValid(size <= MAX_BYTES);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text ? JSON.parse(text + decoder.decode()) : null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function failure(status: number, code: unknown): PolicyProblem {
  if (status === 401) return new PolicyProblem("Member sign-in expired. Sign in again before reviewing.");
  if (status === 403) return new PolicyProblem("The server couldn’t confirm this wallet as a voting member. Check the connected account.");
  if (status === 409 || code === "PENDING_POLICY_NOT_FOUND") return new PolicyProblem(
    code === "SIGNATURE_ALREADY_STORED" ? "This wallet already signed. Refresh to see the latest count."
      : "The policy or its signatures changed. Refresh and review the current version.");
  if (status === 429) return new PolicyProblem("The server is limiting policy requests. Wait before trying again.");
  return new PolicyProblem("Couldn’t confirm the policy request. Refresh before trying again.", status >= 500);
}

/** Reads use no credentials. Only an explicit member grant can make a private request. */
export function serverClient(serverUrl: string, request: MemberFetch = (url, init) => fetch(url, init)): PolicyHost {
  const origin = normalizeOrigin(serverUrl);
  const call = async (multisig: string, suffix: string, options: {
    signal?: AbortSignal | undefined;
    member?: MemberFetch;
    method?: "PUT" | "POST";
    body?: unknown;
    absent?: string;
  } = {}): Promise<unknown> => {
    requireValid(origin && origin === serverUrl, "No server is set. Choose a policy service in Settings.");
    requireValid(isAddress(multisig));
    const { method = "GET", body, signal, member } = options;
    requireValid((method === "GET" && !suffix.includes("/runs/")) || typeof member === "function", "Sign in before making a member request.");
    const url = origin + "/v1/squadrons/" + multisig + suffix;
    const deadline = AbortSignal.timeout(12_000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    combined.throwIfAborted();
    const response = await (member ?? request)(url, {
      method, signal: combined, credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let value: unknown;
    try {
      requireValid(!response.redirected && response.type !== "opaqueredirect" && (!response.url || response.url === url));
      value = await payload(response);
      combined.throwIfAborted();
      if (response.ok) requireValid(response.status === (method === "POST" ? 201 : 200) && value !== null);
    } catch (error) {
      if (method !== "GET") throw new PolicyProblem("Couldn’t verify the policy response.", true);
      throw error;
    }
    if (!response.ok) {
      const code: unknown = (value as { error?: { code?: unknown } } | null)?.error?.code;
      if (response.status === 404 && options.absent) {
        if (code === options.absent) return null;
        throw new PolicyUnavailable(code);
      }
      throw failure(response.status, code);
    }
    return value;
  };
  return {
    async read(m, signal) {
      const value = await call(m, "/policy", { signal, absent: "POLICY_NOT_FOUND" });
      return value === null ? null : parsePolicy(value);
    },
    async pending(m, signal) {
      const value = await call(m, "/policy/pending", { signal, absent: "PENDING_POLICY_NOT_FOUND" });
      return value === null ? null : parsePending(value);
    },
    async agentReads(m, signal) {
      const value = await call(m, "/agent", { signal, absent: "AGENT_NOT_FOUND" });
      if (value === null) return null;
      const { reads, lastRunId } = parseAgent(value, m);
      return lastRunId ? { ...reads, lastRunId } : reads;
    },
    async runHash(m, runId, member, signal) {
      requireValid(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId));
      const data = AgentRunRecordSchema.safeParse(await call(m, "/agent/runs/" + runId, { member, signal }));
      requireValid(data.success && data.data.runId === runId && data.data.multisig === m);
      return data.data.policyHash;
    },
    async write(m, policy, member, signal) {
      const body = parsePolicy(policy);
      const raw = await call(m, "/policy", { signal, member, method: "PUT", body });
      try {
        const result = parsePolicy(raw);
        requireValid(canonicalJson(result) === canonicalJson(body));
        return result;
      } catch {
        throw new PolicyProblem("The server returned a different policy.", true);
      }
    },
    async endorse(m, signature, member, signal) {
      const { hash, signedBy, sig } = signature;
      requireValid(/^[0-9a-f]{64}$/.test(hash) && isAddress(signedBy) && SigSchema.safeParse(sig).success);
      const raw = await call(m, "/policy/signatures", { signal, member, method: "POST", body: { hash, signedBy, sig } });
      try {
        const result = parseApproval(raw);
        requireValid(result.policyHash === hash && result.signers.includes(signedBy));
        return result;
      } catch {
        throw new PolicyProblem("The server didn’t confirm this signature.", true);
      }
    },
  };
}
