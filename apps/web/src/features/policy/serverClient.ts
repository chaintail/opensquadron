/**
 * The release client: talks to the OpenSquadron server named in Settings.
 *
 *   GET  /v1/squadrons/:multisig/policy       -> Policy, or 404 POLICY_NOT_FOUND
 *   PUT  /v1/squadrons/:multisig/policy       -> Policy (member session; hash, signer and version checked)
 *   GET  /v1/squadrons/:multisig/agent        -> AgentView (its `lastRunId`)
 *   GET  /v1/squadrons/:multisig/agent/runs/:runId -> AgentRunRecord (its `policyHash`)
 *
 * The server answers PUT only to the member session of `POST /v1/session`; this client sends no key.
 * Nothing it reads is trusted for what a person signs: the screen checks the policy's hash and the
 * signer's signature itself before it shows the policy as in force.
 */
import type { Address } from "@opensquadron/contracts";
import type { AgentRunRecord, AgentView, Policy } from "@opensquadron/contracts/agentic";
import { PolicyUnavailable, type AgentReads, type PolicyClient } from "./client.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function missing(response: Response, expected: "POLICY_NOT_FOUND" | "AGENT_NOT_FOUND"): Promise<null> {
  const body = await response.json().catch(() => null);
  const code = body?.error?.code;
  if (code === expected) return null;
  throw new PolicyUnavailable(code);
}

export function serverClient(serverUrl: string, fetcher: Fetch = (url, init) => fetch(url, init)): PolicyClient {
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => {
    if (serverUrl === "") throw new Error("No server is set");
    const init: RequestInit = { method, credentials: "include", headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) } };
    if (body !== undefined) init.body = JSON.stringify(body);
    return fetcher(`${serverUrl}/v1/squadrons/${path}`, init);
  };
  const policyPath = (m: Address) => `${m}/policy`;
  return {
    async read(multisig) {
      const r = await call("GET", policyPath(multisig));
      if (r.status === 404) return missing(r, "POLICY_NOT_FOUND");
      if (!r.ok) throw new Error(`Server answered ${r.status}`);
      return (await r.json()) as Policy;
    },
    async write(multisig, policy) {
      const r = await call("PUT", policyPath(multisig), policy);
      if (!r.ok) throw new Error(`Server answered ${r.status}`);
      return (await r.json()) as Policy;
    },
    async agentReads(multisig): Promise<AgentReads | null> {
      const a = await call("GET", `${multisig}/agent`);
      if (a.status === 404) return missing(a, "AGENT_NOT_FOUND");
      if (!a.ok) throw new Error(`Server answered ${a.status}`);
      const view = (await a.json()) as AgentView;
      if (!view.lastRunId) return null;
      const r = await call("GET", `${multisig}/agent/runs/${encodeURIComponent(view.lastRunId)}`);
      if (!r.ok) throw new Error(`Server answered ${r.status}`);
      const run = (await r.json()) as AgentRunRecord;
      return { hash: run.policyHash };
    },
  };
}
