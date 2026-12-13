import { BriefingSchema } from "@opensquadron/contracts";
import type { Briefing } from "@opensquadron/contracts";
import {
  AgentCreatedSchema, AgentCreateRequestSchema, AgentPatchSchema, AgentRunRecordSchema,
  AgentViewSchema, canonicalJson, RUN_ID_PATTERN,
} from "@opensquadron/contracts/agentic";
import type {
  AgentCreateRequest, AgentPatch, AgentRunRecord, AgentView,
} from "@opensquadron/contracts/agentic";
import { isAddress } from "../../app/address.ts";
import { normalizeOrigin } from "../../app/settings.ts";
import type { MemberFetch } from "../connect/memberSession.ts";
import { parseAgent } from "../policy/protocol.ts";
import type { Status } from "../policy/protocol.ts";

export type Agent = AgentView & { approval?: Status };
export type RecordedRun = { state: "recorded"; runId: string; at: number; statusRead: "before" | "after" };
export const RUN_ID = new RegExp(RUN_ID_PATTERN);
export const BRIEF_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const PAGE_SIZE = 8;
const badText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export type Issue = "unavailable" | "rpc" | "notOffered" | "unconfigured" | "changed" | "missing" |
  "member" | "signIn" | "limited" | "invalid" | "policy" | "uncertain" | "runUncertain" | "disabled";

const messages: Record<Issue, string> = {
  rpc: "The server couldn’t verify the squadron. You can still request a pause.",
  unavailable: "Couldn’t reach the agent service. Check your connection and try again.",
  notOffered: "This server doesn’t offer an agent for this squadron. You can still use your vault and proposals.",
  unconfigured: "This server can show records, but its agent key service isn’t available.",
  changed: "The agent changed during review. Refresh and check the latest details.",
  missing: "This record is unavailable. Return to the agent to see its latest activity.",
  member: "This service requires a current squadron member. Check your wallet and try again.",
  signIn: "Sign in with a member wallet to continue.",
  limited: "Too many requests. Give the service a moment, then refresh.",
  invalid: "The server sent details that couldn’t be verified. Check your connection settings.",
  policy: "Review the current policy and signatures before running the agent.",
  runUncertain: "The service couldn’t confirm this run. It may have created a proposal. Check recent runs and proposals before trying again.",
  uncertain: "The result couldn’t be confirmed. Check the latest activity before trying again.",
  disabled: "This server can’t perform that action right now. Your vault is still available.",
};
export class AgentIssue extends Error {
  readonly issue: Issue;
  constructor(issue: Issue) {
    super(messages[issue]);
    this.issue = issue;
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new AgentIssue("invalid");
}

export function agentError(error: unknown): string {
  return error instanceof AgentIssue ? error.message : messages.unavailable;
}

function validDate(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000;
}

export function profile(value: unknown, multisig: string): Agent {
  const data = AgentViewSchema.safeParse(value);
  check(data.success);
  const agent = data.data;
  check(agent.key !== multisig && isAddress(agent.key) && agent.multisig === multisig);
  check(new Set(agent.duties).size === agent.duties.length);
  check(validDate(agent.createdAt) && (agent.lastRunAt === undefined || validDate(agent.lastRunAt)));
  check(agent.label.trim() && !badText.test(agent.label));
  check(agent.mode !== "rule" || agent.provider === "none");
  check(agent.mode !== "model" || agent.provider !== "none");
  check(!agent.model || (!badText.test(agent.model) && agent.model.length <= 120));
  let approval: Status | undefined;
  try { approval = parseAgent(value, multisig).reads.approval; }
  catch { throw new AgentIssue("invalid"); }
  return { ...agent, ...(approval && { approval }) };
}

/** The server can supply a new public key, never additional permissions or a transaction. */
export function createdProfile(value: unknown, multisig: string): Agent {
  const result = AgentCreatedSchema.safeParse(value);
  check(result.success);
  const { agent, addMember } = result.data;
  check(agent.state !== "active" && addMember.op === "addMember");
  const m = addMember.newMember;
  check(m.key === agent.key && m.initiate && !m.vote && !m.execute);
  return profile(agent, multisig);
}

export async function validateRun(value: unknown, multisig: string, id?: string): Promise<AgentRunRecord> {
  const result = AgentRunRecordSchema.safeParse(value);
  check(result.success);
  const run = result.data;
  check(run.multisig === multisig && (id === undefined || run.runId === id));
  check(validDate(run.at) && run.inputs.every(input => validDate(input.observedAt)));
  check(new Set(run.options.map(option => option.id)).size === run.options.length);
  if (run.chosen) check(run.options.some(option => option.id === run.chosen!.id));
  check(run.status !== "proposed" || (!!run.chosen && !!run.proposal));
  check(!run.proposal || run.status === "proposed");
  const bytes = new TextEncoder().encode(canonicalJson(run.inputs));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  check(hash === run.inputsHash);
  return run;
}

export function validateBriefing(value: unknown, multisig: string, id?: string): Briefing {
  const result = BriefingSchema.safeParse(value);
  check(result.success);
  const briefing = result.data;
  check(briefing.multisig === multisig && BRIEF_ID.test(briefing.id) && (!id || briefing.id === id));
  check(validDate(briefing.at));
  check(briefing.previousAt === null || (validDate(briefing.previousAt) && briefing.previousAt < briefing.at));
  check(!briefing.runId || RUN_ID.test(briefing.runId));
  for (const row of briefing.agent) {
    check(validDate(row.at) && RUN_ID.test(row.runId) && row.link.to === "run" && row.link.runId === row.runId);
  }
  for (const row of briefing.breaches) check(row.link.to === "policy" && row.link.rule === row.rule);
  for (const row of briefing.pending) check(row.link.to === "proposal" && row.link.transactionIndex === row.transactionIndex);
  for (const row of briefing.changes) {
    const link = row.link;
    switch (row.kind) {
      case "proposal": check(link.to === "proposal" && link.transactionIndex === row.transactionIndex); break;
      case "price": check(link.to === "asset" && link.mint === row.asset.mint); break;
      case "balance": check(link.to === "vault" && link.vaultIndex === row.vaultIndex); break;
      case "position": check(link.to === "position" && link.venue === row.venue && isAddress(link.account)); break;
    }
  }
  return briefing;
}

// A scheduler may write another record while a manual run is in flight.
// Only the receipt, bound to this response, can identify the requested run.
function recordedRun(raw: unknown, agent: Agent, previous?: string): RecordedRun {
  const receipt = (raw as { runReceipt?: Record<string, unknown> }).runReceipt;
  check(receipt && receipt.state === "recorded" && (receipt.statusRead === "before" || receipt.statusRead === "after"));
  const { runId, at, statusRead } = receipt;
  check(typeof runId === "string" && RUN_ID.test(runId) && runId !== previous && runId === agent.lastRunId);
  check(typeof at === "number" && validDate(at) && at === agent.lastRunAt && at >= agent.createdAt);
  return { state: "recorded", runId, at, statusRead };
}

function failure(status: number, raw: unknown, write: boolean): AgentIssue {
  const code = (raw as { error?: { code?: unknown } } | null)?.error?.code;
  if (status === 401) return new AgentIssue("signIn");
  if (status === 403) return new AgentIssue("member");
  if (status === 429) return new AgentIssue("limited");
  if (status === 404 && code === "AGENT_NOT_OFFERED") return new AgentIssue("notOffered");
  if (status === 404 && (code === "RUN_NOT_FOUND" || code === "BRIEFING_NOT_FOUND")) return new AgentIssue("missing");
  if (status === 503 && code === "AGENT_RUN_UNCERTAIN") return new AgentIssue("runUncertain");
  if (status === 503 && code === "SQUADRON_UNAVAILABLE") return new AgentIssue("rpc");
  if (status === 503 && code === "AGENT_UNAVAILABLE") return new AgentIssue("unconfigured");
  if (status === 409 && code === "POLICY_REQUIRED") return new AgentIssue("policy");
  if (status === 409 || status === 412) return new AgentIssue("changed");
  if (write && status >= 400 && status < 500) return new AgentIssue("disabled");
  return new AgentIssue(write ? "uncertain" : "unavailable");
}

async function responseBody(response: Response, url: string, signal: AbortSignal) {
  check(!response.redirected && response.type !== "opaqueredirect" && (!response.url || response.url === url));
  check(/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? ""));
  const max = 2 * 1024 * 1024;
  check(response.body && Number(response.headers.get("content-length")) <= max);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, text = "";
  try {
    for (;;) {
      const result = await reader.read();
      signal.throwIfAborted();
      if (result.done) break;
      bytes += result.value.length;
      check(bytes <= max);
      text += decoder.decode(result.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally { void reader.cancel().catch(() => {}); }
}

export function reviewed(agent: Agent) {
  return canonicalJson({
    key: agent.key, state: agent.state, mode: agent.mode, provider: agent.provider, model: agent.model ?? null,
    createdAt: agent.createdAt, label: agent.label, duties: [...agent.duties].sort(), approval: agent.approval ?? null,
  });
}
function checkPage<T extends { at: number }>(rows: T[], id: (row: T) => string, before?: string) {
  check(new Set(rows.map(id)).size === rows.length);
  check(rows.every((row, i) => id(row) !== before && (!i || rows[i-1]!.at >= row.at)));
  return rows;
}

export function agentClient(origin: string, multisig: string, member?: MemberFetch, request: MemberFetch = fetch) {
  check(!!origin && normalizeOrigin(origin) === origin && isAddress(multisig));
  const base = origin + "/v1/squadrons/" + multisig + "/agent";
  async function call(path: string, signal: AbortSignal, method: "GET" | "PATCH" | "POST" = "GET", body?: unknown) {
    const write = method !== "GET";
    const publicRead = !path && !write;
    const send = publicRead ? request : member;
    if (!send) throw new AgentIssue("signIn");
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(method === "PATCH" ? 30_000 : 12_000)]);
    const url = base + path;
    try {
      const response = await send(url, {
        method, signal: deadline, credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { accept: "application/json", ...(write && { "content-type": "application/json" }) },
        ...(write && { body: JSON.stringify(body) }),
      });
      if (response.status === 401 || response.status === 403 || response.status === 429) throw failure(response.status, null, write);
      const raw = await responseBody(response, url, deadline);
      deadline.throwIfAborted();
      if (response.status === 404 && publicRead && (raw as { error?: { code?: string } } | null)?.error?.code === "AGENT_NOT_FOUND") return null;
      if (response.status !== (method === "POST" ? 201 : 200)) throw failure(response.status, raw, write);
      check(raw !== null);
      return raw;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AgentIssue && !(write && error.issue === "invalid")) throw error;
      throw new AgentIssue(write ? "uncertain" : "unavailable");
    }
  }
  async function status(signal: AbortSignal) {
    const result = await call("", signal);
    return result === null ? null : profile(result, multisig);
  }
  function pagePath(section: "runs" | "briefings", before?: string) {
    if (before !== undefined) check((section === "runs" ? RUN_ID : BRIEF_ID).test(before));
    return "/" + section + "?limit=" + PAGE_SIZE + (before ? "&before=" + encodeURIComponent(before) : "");
  }
  return {
    status,
    async create(input: AgentCreateRequest, signal: AbortSignal) {
      const fields = AgentCreateRequestSchema.parse(input);
      check(!fields.label || (fields.label.trim() && !badText.test(fields.label)));
      if (await status(signal)) throw new AgentIssue("changed");
      const result = await call("", signal, "POST", fields);
      try {
        const agent = createdProfile(result, multisig);
        check(!fields.label || fields.label === agent.label);
        check(!fields.duties || sameDuties(fields.duties, agent.duties));
        return agent;
      } catch { throw new AgentIssue("uncertain"); }
    },
    async pauseDuringOutage(signal: AbortSignal) {
      const raw = await call("", signal, "PATCH", { paused: true });
      try {
        if (profile(raw, multisig).state !== "paused") throw new AgentIssue("uncertain");
      } catch { throw new AgentIssue("uncertain"); }
    },
    async update(shown: Agent, patch: AgentPatch, signal: AbortSignal): Promise<Agent & { runReceipt?: RecordedRun }> {
      const action = AgentPatchSchema.parse(patch);
      check(shown.multisig === multisig && Object.keys(action).length === 1);
      check(action.paused !== undefined || action.runNow === true || action.duties !== undefined);
      if (action.duties) check(new Set(action.duties).size === action.duties.length);
      // A pause must remain available if the service cannot refresh its chain readings.
      if (action.paused !== true) {
        const fresh = await status(signal);
        if (!fresh || reviewed(fresh) !== reviewed(shown)) throw new AgentIssue("changed");
      }
      const raw = await call("", signal, "PATCH", action).catch(error => {
        if (action.runNow && error instanceof AgentIssue && error.issue === "uncertain") throw new AgentIssue("runUncertain");
        throw error;
      });
      try {
        const agent = profile(raw, multisig);
        check(agent.key === shown.key && agent.createdAt === shown.createdAt);
        if (action.paused !== undefined) check((agent.state === "paused") === action.paused);
        if (action.duties) check(sameDuties(action.duties, agent.duties));
        if (action.runNow) return { ...agent, runReceipt: recordedRun(raw, agent, shown.lastRunId) };
        return agent;
      } catch { throw new AgentIssue(action.runNow ? "runUncertain" : "uncertain"); }
    },
    async runs(signal: AbortSignal, before?: string) {
      const list = await call(pagePath("runs", before), signal);
      check(Array.isArray(list) && list.length <= PAGE_SIZE);
      return checkPage(await Promise.all(list.map(row => validateRun(row, multisig))), row => row.runId, before);
    },
    async run(id: string, signal: AbortSignal) {
      check(RUN_ID.test(id));
      return validateRun(await call("/runs/" + id, signal), multisig, id);
    },
    async briefings(signal: AbortSignal, before?: string) {
      const list = await call(pagePath("briefings", before), signal);
      check(Array.isArray(list) && list.length <= PAGE_SIZE);
      return checkPage(list.map(row => validateBriefing(row, multisig)), row => row.id, before);
    },
    async briefing(id: string, signal: AbortSignal) {
      check(BRIEF_ID.test(id));
      return validateBriefing(await call("/briefings/" + encodeURIComponent(id), signal), multisig, id);
    },
  };
}

export function sameDuties(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && new Set(a).size === a.length && a.every(d => b.includes(d));
}
export type AgentClient = ReturnType<typeof agentClient>;
