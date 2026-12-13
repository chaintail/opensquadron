import type { ProposalView } from "@opensquadron/contracts";
import { AgentViewSchema, runIdFromMemo } from "@opensquadron/contracts/agentic";
import type { AgentRunRecord } from "@opensquadron/contracts/agentic";
import { isAddress } from "../../app/address.ts";
import type { Settings } from "../../app/settings.ts";
import { memberDestination } from "../../features/connect/memberSession.ts";
import type { MemberFetch } from "../../features/connect/memberSession.ts";
import { EvidenceError, inspectAgentProposal } from "./proof.ts";
import type { RunProposalProof } from "./proof.ts";

export type LinkEvidence = Extract<RunProposalProof, { ok: true }>;
export type Explanation =
  | { kind: "absent" | "offline" | "signIn" | "membership" | "unverified" | "unavailable" }
  | { kind: "ready"; run: AgentRunRecord; proof: LinkEvidence };

export type ReaderScope = {
  settings: Settings;
  appOrigin: string;
  configuredServer: string;
  proposal: ProposalView;
  wallet?: string;
  member?: MemberFetch;
  request?: typeof fetch;
};

async function read(url: string, fetcher: MemberFetch, signal: AbortSignal, limit: number): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetcher(url, {
    method: "GET", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", cache: "no-store",
    signal, headers: { accept: "application/json" },
  });
  if (response.redirected || response.type === "opaqueredirect" || (response.url && url !== response.url)) {
    throw new EvidenceError("unverified");
  }
  if (response.status === 401 || response.status === 403) throw new EvidenceError("membership");
  if (response.status === 404) return null;
  if (response.status !== 200 || !response.body) throw new EvidenceError("unavailable");
  if (Number(response.headers.get("content-length")) > limit) throw new EvidenceError("unverified");
  const reader = response.body.getReader();
  const decode = new TextDecoder("utf-8", { fatal: true });
  let length = 0, text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return JSON.parse(text + decode.decode());
      length += chunk.value.length;
      if (length > limit) throw new EvidenceError("unverified");
      text += decode.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** The public agent endpoint is only a lookup. Before requesting a private run we verify both
 * the member and the actual proposal creation. A URL or proposal memo never supplies a run id. */
export async function readExplanation(scope: ReaderScope, lifetime: AbortSignal): Promise<Explanation> {
  const { settings, proposal, member, wallet, request = globalThis.fetch } = scope;
  const { multisig } = proposal;
  const hinted = runIdFromMemo(proposal.memo) !== null;
  const absent = { kind: "absent" } as const;
  if (proposal.kind !== "vault" || !isAddress(multisig) || !isAddress(proposal.creator)) return absent;
  const destination = memberDestination(scope.appOrigin, settings.serverUrl, scope.configuredServer);
  if (settings.network !== "mainnet-beta" || !destination.ok) return hinted ? { kind: "offline" } : absent;
  const agentUrl = destination.origin.server + "/v1/squadrons/" + multisig + "/agent";
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(25_000)]);
  try {
    const registration = AgentViewSchema.safeParse(await read(agentUrl, request, signal, 64 * 1024));
    if (!registration.success || registration.data.multisig !== multisig || registration.data.key !== proposal.creator) {
      return hinted ? { kind: "unverified" } : absent;
    }
    if (registration.data.state === "notMember") return { kind: "unverified" };
    if (!wallet) return { kind: "signIn" };
    const proof = await inspectAgentProposal({
      settings, multisig, wallet, proposal, agent: registration.data, signal, request,
      readRun: member ? (id, grant) => read(agentUrl + "/runs/" + encodeURIComponent(id), member, grant, 512 * 1024) : undefined,
    });
    signal.throwIfAborted();
    if (!proof.ok) return { kind: proof.reason === "noProposal" ? "unverified" : proof.reason };
    const { record, ...link } = proof;
    if (!member) return { kind: "signIn" };
    return record ? { kind: "ready", run: record, proof: link } : { kind: "unavailable" };
  } catch {
    // An unavailable host alone says nothing about an ordinary proposal.
    return hinted ? { kind: "unavailable" } : absent;
  }
}
